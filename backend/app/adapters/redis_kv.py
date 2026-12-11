"""Redis adapter: real Redis commands and Lua EVAL/EVALSHA, SLOWLOG microsecond timings, and keyspace notifications.

Each sandbox is isolated under the key prefix `sb:<sandbox>:`.
- Key names are transparently prefixed on input (including `KEYS`/`SCAN` patterns and Lua `EVAL`/`EVALSHA` `KEYS` args)
  and stripped on output so every sandbox sees clean key names matching the UI and mock dataset.
- Write/update/delete touches come from Redis keyspace notifications (`__keyspace@0__:sb:<sandbox>:*`, enabled with `KEA`).
- Execution durations come from Redis `SLOWLOG` (`slowlog-log-slower-than 0`, microsecond resolution), falling back to
  measured round-trip time if `SLOWLOG` has no entry.
- Lua `EVAL` / `EVALSHA` runs atomically on real Redis; a short-lived `MONITOR` listener captures inner `[0 lua]`
  `redis.call(...)` invocations with their real order and arguments without altering the script or its SHA1 hash.
"""
from __future__ import annotations

import asyncio
import hashlib
import re
import time
from typing import Any, AsyncIterator, Literal

import redis.asyncio as aioredis
from redis.exceptions import NoScriptError, RedisError, ResponseError

from .. import config
from ..contract import Data, Diagnostic, Done, Error, ExecEvent, HlKind, Preset, Result, Step, Touch

SEED_ORDER = [
    "session:ana",
    "user:1",
    "user:2",
    "cart:ana",
    "cart:ben",
    "views:product:10",
    "top:buyers",
    "stock:keyboard",
    "rate:ip:10.0.0.7",
]

CACHE_SCRIPT = "return redis.call('ZREVRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1, 'WITHSCORES')"
CACHE_SCRIPT_SHA = hashlib.sha1(CACHE_SCRIPT.encode("utf-8")).hexdigest()

PRESETS = [
    Preset(name="Read a session", blurb="O(1) hash lookup in memory", query="HGETALL session:ana"),
    Preset(name="Follow references", blurb="Session → user → cart: one lookup per hop, Redis does not join", query="HGETALL session:ana\nHGETALL user:1\nLRANGE cart:ana 0 -1"),
    Preset(name="Atomic counter", blurb="Two clients, no lost update", query="INCR views:product:10\nINCR views:product:10"),
    Preset(name="Key with expiry", blurb="Deletes itself after 30 seconds", query="SET otp:chen 481920 EX 30\nTTL otp:chen"),
    Preset(name="Leaderboard", blurb="Sorted set, highest first", query="ZADD top:buyers 512 chen\nZREVRANGE top:buyers 0 2 WITHSCORES"),
    Preset(name="Last item race", blurb="DECR is atomic: the second buyer gets -1 and knows they lost", query="DECR stock:keyboard\nDECR stock:keyboard"),
    Preset(
        name="Lua: buy if in stock",
        blurb="Check and decrement in one atomic script",
        query=(
            "SET stock:keyboard 1\n"
            "EVAL \"local stock = tonumber(redis.call('GET', KEYS[1]))\n"
            "if stock and stock > 0 then\n"
            "  redis.call('DECR', KEYS[1])\n"
            "  return 'bought'\n"
            "end\n"
            "return 'sold out'\" 1 stock:keyboard\n"
            "EVAL \"local stock = tonumber(redis.call('GET', KEYS[1]))\n"
            "if stock and stock > 0 then\n"
            "  redis.call('DECR', KEYS[1])\n"
            "  return 'bought'\n"
            "end\n"
            "return 'sold out'\" 1 stock:keyboard"
        ),
    ),
    Preset(
        name="Lua: rate limiter",
        blurb="Count requests per window with INCR + EXPIRE",
        query=(
            "EVAL \"local n = redis.call('INCR', KEYS[1])\n"
            "if n == 1 then\n"
            "  redis.call('EXPIRE', KEYS[1], ARGV[1])\n"
            "end\n"
            "if n > tonumber(ARGV[2]) then\n"
            "  return 'blocked'\n"
            "end\n"
            "return 'allowed ' .. n .. '/' .. ARGV[2]\" 1 rate:ip:10.0.0.9 60 3"
        ),
    ),
    Preset(
        name="Lua: cache a script",
        blurb="SCRIPT LOAD once, then EVALSHA by hash",
        query=f'SCRIPT LOAD "{CACHE_SCRIPT}"\nEVALSHA {CACHE_SCRIPT_SHA} 1 top:buyers 2',
    ),
]

# Command metadata: (usage, min_args, kind, key_spec)
# key_spec: "first" | "all" | "even" | "two" | "pattern" | "scan" | "eval" | "none"
REDIS_SPECS: dict[str, tuple[str, int, Literal["read", "write"], str]] = {
    "GET": ("GET key", 1, "read", "first"),
    "SET": ("SET key value [EX seconds] [PX ms] [NX|XX]", 2, "write", "first"),
    "SETNX": ("SETNX key value", 2, "write", "first"),
    "SETEX": ("SETEX key seconds value", 3, "write", "first"),
    "GETSET": ("GETSET key value", 2, "write", "first"),
    "GETDEL": ("GETDEL key", 1, "write", "first"),
    "APPEND": ("APPEND key value", 2, "write", "first"),
    "STRLEN": ("STRLEN key", 1, "read", "first"),
    "MGET": ("MGET key [key ...]", 1, "read", "all"),
    "MSET": ("MSET key value [key value ...]", 2, "write", "even"),
    "MSETNX": ("MSETNX key value [key value ...]", 2, "write", "even"),
    "DEL": ("DEL key [key ...]", 1, "write", "all"),
    "UNLINK": ("UNLINK key [key ...]", 1, "write", "all"),
    "EXISTS": ("EXISTS key [key ...]", 1, "read", "all"),
    "TYPE": ("TYPE key", 1, "read", "first"),
    "RENAME": ("RENAME key newkey", 2, "write", "two"),
    "RENAMENX": ("RENAMENX key newkey", 2, "write", "two"),
    "INCR": ("INCR key", 1, "write", "first"),
    "INCRBY": ("INCRBY key increment", 2, "write", "first"),
    "INCRBYFLOAT": ("INCRBYFLOAT key increment", 2, "write", "first"),
    "DECR": ("DECR key", 1, "write", "first"),
    "DECRBY": ("DECRBY key decrement", 2, "write", "first"),
    "EXPIRE": ("EXPIRE key seconds", 2, "write", "first"),
    "PEXPIRE": ("PEXPIRE key milliseconds", 2, "write", "first"),
    "PERSIST": ("PERSIST key", 1, "write", "first"),
    "TTL": ("TTL key", 1, "read", "first"),
    "PTTL": ("PTTL key", 1, "read", "first"),
    "HGET": ("HGET key field", 2, "read", "first"),
    "HSET": ("HSET key field value [field value ...]", 3, "write", "first"),
    "HMSET": ("HMSET key field value [field value ...]", 3, "write", "first"),
    "HMGET": ("HMGET key field [field ...]", 2, "read", "first"),
    "HGETALL": ("HGETALL key", 1, "read", "first"),
    "HDEL": ("HDEL key field [field ...]", 2, "write", "first"),
    "HEXISTS": ("HEXISTS key field", 2, "read", "first"),
    "HLEN": ("HLEN key", 1, "read", "first"),
    "HKEYS": ("HKEYS key", 1, "read", "first"),
    "HVALS": ("HVALS key", 1, "read", "first"),
    "HINCRBY": ("HINCRBY key field increment", 3, "write", "first"),
    "LPUSH": ("LPUSH key element [element ...]", 2, "write", "first"),
    "RPUSH": ("RPUSH key element [element ...]", 2, "write", "first"),
    "LPOP": ("LPOP key [count]", 1, "write", "first"),
    "RPOP": ("RPOP key [count]", 1, "write", "first"),
    "LRANGE": ("LRANGE key start stop", 3, "read", "first"),
    "LLEN": ("LLEN key", 1, "read", "first"),
    "LINDEX": ("LINDEX key index", 2, "read", "first"),
    "LSET": ("LSET key index element", 3, "write", "first"),
    "SADD": ("SADD key member [member ...]", 2, "write", "first"),
    "SREM": ("SREM key member [member ...]", 2, "write", "first"),
    "SMEMBERS": ("SMEMBERS key", 1, "read", "first"),
    "SISMEMBER": ("SISMEMBER key member", 2, "read", "first"),
    "SCARD": ("SCARD key", 1, "read", "first"),
    "ZADD": ("ZADD key score member [score member ...]", 3, "write", "first"),
    "ZREM": ("ZREM key member [member ...]", 2, "write", "first"),
    "ZINCRBY": ("ZINCRBY key increment member", 3, "write", "first"),
    "ZSCORE": ("ZSCORE key member", 2, "read", "first"),
    "ZRANK": ("ZRANK key member", 2, "read", "first"),
    "ZREVRANK": ("ZREVRANK key member", 2, "read", "first"),
    "ZCARD": ("ZCARD key", 1, "read", "first"),
    "ZRANGE": ("ZRANGE key start stop [WITHSCORES]", 3, "read", "first"),
    "ZREVRANGE": ("ZREVRANGE key start stop [WITHSCORES]", 3, "read", "first"),
    "ZRANGEBYSCORE": ("ZRANGEBYSCORE key min max [WITHSCORES]", 3, "read", "first"),
    "XADD": ("XADD key id field value [field value ...]", 4, "write", "first"),
    "XLEN": ("XLEN key", 1, "read", "first"),
    "XRANGE": ("XRANGE key start end [COUNT count]", 3, "read", "first"),
    "KEYS": ("KEYS pattern", 1, "read", "pattern"),
    "SCAN": ("SCAN cursor [MATCH pattern] [COUNT count]", 1, "read", "scan"),
    "EVAL": ('EVAL "script" numkeys [key ...] [arg ...]', 2, "write", "eval"),
    "EVALSHA": ("EVALSHA sha1 numkeys [key ...] [arg ...]", 2, "write", "eval"),
    "SCRIPT": ('SCRIPT LOAD "script" | SCRIPT EXISTS sha1 | SCRIPT FLUSH', 1, "read", "none"),
    "MULTI": ("MULTI", 0, "write", "none"),
    "EXEC": ("EXEC", 0, "write", "none"),
    "DISCARD": ("DISCARD", 0, "write", "none"),
    "PING": ("PING [message]", 0, "read", "none"),
    "ECHO": ("ECHO message", 1, "read", "none"),
}

DENIED_CMDS = {
    "FLUSHALL", "FLUSHDB", "CONFIG", "SHUTDOWN", "DEBUG", "SLAVEOF", "REPLICAOF",
    "MODULE", "ACL", "BGSAVE", "BGREWRITEAOF", "SAVE", "CLIENT", "MONITOR",
    "SUBSCRIBE", "PSUBSCRIBE", "PUBLISH", "MIGRATE", "RESTORE", "DUMP", "SELECT",
    "SWAPDB", "FAILOVER", "CLUSTER", "LATENCY", "MEMORY", "SLOWLOG",
}

DELETE_EVENTS = {"del", "expired", "evicted", "trimmed"}


class CommandParseError(Exception):
    pass


def split_commands(text: str) -> list[dict[str, Any]]:
    """Split editor text into [{tokens, line, raw}, ...]. Quoted strings may span multiple lines (for Lua)."""
    out: list[dict[str, Any]] = []
    tokens: list[str] = []
    cur = ""
    q: str | None = None
    has = False
    line = 1
    start_line = 1
    raw = ""

    def end_tok() -> None:
        nonlocal cur, has
        if has:
            tokens.append(cur)
            cur = ""
            has = False

    def end_cmd() -> None:
        nonlocal tokens, raw
        end_tok()
        if tokens:
            out.append({"tokens": tokens, "line": start_line, "raw": raw.strip()})
        tokens = []
        raw = ""

    i = 0
    n = len(text)
    while i < n:
        c = text[i]
        if q:
            raw += c
            if c == "\\" and i + 1 < n and (text[i + 1] == q or text[i + 1] == "\\"):
                i += 1
                cur += text[i]
                raw += text[i]
                i += 1
                continue
            if c == q:
                q = None
                i += 1
                continue
            if c == "\n":
                line += 1
            cur += c
            i += 1
            continue

        if c == "\n":
            line += 1
            end_cmd()
            start_line = line
            i += 1
            continue
        if not tokens and not has and c == "#":
            while i < n and text[i] != "\n":
                i += 1
            continue
        raw += c
        if c in ('"', "'"):
            q = c
            has = True
            if not tokens and not cur:
                start_line = line
            i += 1
            continue
        if c.isspace():
            end_tok()
            i += 1
            continue
        if not tokens and not has:
            start_line = line
        cur += c
        has = True
        i += 1

    if q:
        raise CommandParseError("ERR unbalanced quotes in request")
    end_cmd()
    return out


def _pfx(sandbox: str) -> str:
    return f"sb:{sandbox}:"


def _strip_prefix(val: Any, prefix: str) -> Any:
    if isinstance(val, str):
        return val[len(prefix):] if val.startswith(prefix) else val
    if isinstance(val, list):
        return [_strip_prefix(x, prefix) for x in val]
    return val


def show_reply(r: Any) -> str:
    if r is None:
        return "(nil)"
    if isinstance(r, bool):
        return "(integer) 1" if r else "(integer) 0"
    if isinstance(r, int):
        return f"(integer) {r}"
    if isinstance(r, float):
        return str(int(r) if r.is_integer() else r)
    if isinstance(r, bytes):
        return r.decode("utf-8", errors="replace")
    if isinstance(r, (list, tuple)):
        return "  ".join(show_reply(x) for x in r) if r else "(empty array)"
    return str(r)


def _rewrite_args(cmd: str, args: list[str], prefix: str) -> tuple[list[str], list[str]]:
    """Return (rewritten_args_for_redis, unprefixed_target_keys)."""
    C = cmd.upper()
    spec = REDIS_SPECS.get(C)
    mode = spec[3] if spec else "none"
    if mode == "first" and args:
        return [prefix + args[0], *args[1:]], [args[0]]
    if mode == "two" and len(args) >= 2:
        return [prefix + args[0], prefix + args[1], *args[2:]], [args[0], args[1]]
    if mode == "all":
        return [prefix + a for a in args], list(args)
    if mode == "even":
        rw = [(prefix + a if idx % 2 == 0 else a) for idx, a in enumerate(args)]
        keys = [a for idx, a in enumerate(args) if idx % 2 == 0]
        return rw, keys
    if mode == "pattern" and args:
        return [prefix + args[0], *args[1:]], []
    if mode == "scan":
        rw = list(args)
        upper = [a.upper() for a in rw]
        if "MATCH" in upper:
            mi = upper.index("MATCH")
            if mi + 1 < len(rw):
                rw[mi + 1] = prefix + rw[mi + 1]
        else:
            rw.extend(["MATCH", prefix + "*"])
        if "COUNT" not in upper:
            rw.extend(["COUNT", "500"])
        return rw, []
    if mode == "eval" and len(args) >= 2:
        nk = int(args[1])
        keys = args[2: 2 + nk]
        argv = args[2 + nk:]
        return [args[0], args[1], *[prefix + k for k in keys], *argv], keys
    return list(args), []


def _parse_monitor_lua_line(line: str, prefix: str) -> tuple[str, list[str]] | None:
    """Parse a Redis MONITOR line like `1733845.12 [0 lua] "DECR" "sb:default:stock:keyboard"`."""
    m = re.match(r"^\d+\.\d+\s+\[\d+\s+lua\]\s+(.+)$", line.strip())
    if not m:
        return None
    rest = m.group(1)
    parts: list[str] = []
    i, n = 0, len(rest)
    while i < n:
        while i < n and rest[i].isspace():
            i += 1
        if i >= n:
            break
        if rest[i] == '"':
            i += 1
            buf = []
            while i < n and rest[i] != '"':
                if rest[i] == "\\" and i + 1 < n:
                    nxt = rest[i + 1]
                    buf.append({"n": "\n", "r": "\r", "t": "\t", '"': '"', "\\": "\\"}.get(nxt, nxt))
                    i += 2
                else:
                    buf.append(rest[i])
                    i += 1
            i += 1  # skip closing quote
            tok = "".join(buf)
            parts.append(tok[len(prefix):] if tok.startswith(prefix) else tok)
        else:
            j = i
            while j < n and not rest[j].isspace():
                j += 1
            tok = rest[i:j]
            parts.append(tok[len(prefix):] if tok.startswith(prefix) else tok)
            i = j
    if not parts:
        return None
    return parts[0].upper(), parts[1:]


class RedisAdapter:
    id = "redis"
    lang = "redis"
    label = "Redis"
    presets = PRESETS

    def __init__(self) -> None:
        self._seeded: set[str] = set()

    def _client(self, raw_replies: bool = False) -> aioredis.Redis:
        client = aioredis.from_url(
            config.REDIS_URL,
            decode_responses=True,
            socket_timeout=config.STATEMENT_TIMEOUT_MS / 1000.0,
            socket_connect_timeout=3.0,
        )
        if raw_replies:
            client.response_callbacks.clear()
        return client

    async def connect(self) -> None:
        async with self._client() as r:
            await r.ping()
            try:
                await r.config_set("notify-keyspace-events", "KEA")
                await r.config_set("slowlog-log-slower-than", "0")
            except RedisError:
                pass

    async def close(self) -> None:
        pass

    async def health(self) -> bool:
        try:
            async with self._client() as r:
                return bool(await r.ping())
        except Exception:
            return False

    async def _list_sandbox_keys(self, r: aioredis.Redis, sandbox: str) -> list[str]:
        prefix = _pfx(sandbox)
        found: list[str] = []
        cursor: int | str = 0
        while True:
            cursor, batch = await r.scan(cursor=cursor, match=prefix + "*", count=500)
            found.extend(batch)
            if int(cursor) == 0:
                break
        # Deduplicate and sort with SEED_ORDER first
        short = sorted(
            {k[len(prefix):] for k in found if k.startswith(prefix) and k != prefix + "__init__"},
            key=lambda k: (SEED_ORDER.index(k) if k in SEED_ORDER else 999, k),
        )
        return short

    async def _ensure_seeded(self, r: aioredis.Redis, sandbox: str) -> None:
        if sandbox in self._seeded:
            return
        prefix = _pfx(sandbox)
        sentinel = prefix + "__init__"
        if not await r.exists(sentinel):
            keys = await self._list_sandbox_keys(r, sandbox)
            if not keys:
                await self._seed(r, sandbox, "seeded")
            else:
                await r.set(sentinel, "1")
        self._seeded.add(sandbox)

    async def _seed(self, r: aioredis.Redis, sandbox: str, mode: Literal["seeded", "empty"]) -> None:
        prefix = _pfx(sandbox)
        # Remove all existing keys in this sandbox
        cursor: int | str = 0
        to_del: list[str] = []
        while True:
            cursor, batch = await r.scan(cursor=cursor, match=prefix + "*", count=500)
            to_del.extend(batch)
            if int(cursor) == 0:
                break
        if to_del:
            await r.delete(*to_del)

        pipe = r.pipeline(transaction=True)
        pipe.set(prefix + "__init__", mode)
        if mode == "seeded":
            # session -> user -> cart: keys that reference other keys by name (a manual reference)
            pipe.hset(prefix + "session:ana", mapping={"user": "user:1", "theme": "dark"})
            pipe.expire(prefix + "session:ana", 1800)
            pipe.hset(prefix + "user:1", mapping={"name": "Ana", "city": "Lisbon", "cart": "cart:ana"})
            pipe.hset(prefix + "user:2", mapping={"name": "Ben", "city": "Austin", "cart": "cart:ben"})
            pipe.rpush(prefix + "cart:ana", "mouse", "monitor")
            pipe.rpush(prefix + "cart:ben", "mouse", "cable")
            pipe.set(prefix + "views:product:10", "1204")
            pipe.zadd(prefix + "top:buyers", {"ana": 403, "ben": 238, "dee": 54})
            pipe.set(prefix + "stock:keyboard", "1")
            pipe.set(prefix + "rate:ip:10.0.0.7", "14", ex=42)
        await pipe.execute()
        self._seeded.add(sandbox)

    async def reset(self, sandbox: str, mode: Literal["seeded", "empty"] = "seeded") -> None:
        async with self._client() as r:
            await self._seed(r, sandbox, mode)

    async def _snapshot_client(self, r: aioredis.Redis, sandbox: str) -> dict[str, Any]:
        prefix = _pfx(sandbox)
        short_keys = await self._list_sandbox_keys(r, sandbox)
        out: list[dict[str, Any]] = []
        for sk in short_keys[: config.MAX_ROWS]:
            fk = prefix + sk
            ktype = await r.type(fk)
            if ktype == "none":
                continue
            ttl_raw = await r.ttl(fk)
            ttl = int(ttl_raw) if ttl_raw is not None and int(ttl_raw) >= 0 else None
            val: Any
            if ktype == "string":
                val = await r.get(fk)
            elif ktype == "hash":
                val = await r.hgetall(fk)
            elif ktype == "list":
                val = await r.lrange(fk, 0, 200)
            elif ktype == "zset":
                pairs = await r.zrange(fk, 0, 200, withscores=True)
                # Preserve high-to-low display consistency or insertion dict
                val = {
                    member: (int(score) if float(score).is_integer() else float(score))
                    for member, score in sorted(pairs, key=lambda x: -x[1])
                }
            elif ktype == "set":
                val = sorted(await r.smembers(fk))
            elif ktype == "stream":
                entries = await r.xrange(fk, count=50)
                val = [{"id": eid, **fields} for eid, fields in entries]
            else:
                val = str(ktype)
            out.append({"key": sk, "type": ktype, "value": val, "ttl": ttl})
        return {"kind": "kv", "keys": out}

    async def snapshot(self, sandbox: str) -> dict[str, Any]:
        async with self._client() as r:
            await self._ensure_seeded(r, sandbox)
            return await self._snapshot_client(r, sandbox)

    async def validate(self, sandbox: str, query: str) -> list[Diagnostic]:
        if not query or not query.strip():
            return []
        try:
            cmds = split_commands(query)
        except CommandParseError:
            lines = query.split("\n")
            n = len(lines)
            return [
                Diagnostic(
                    message="Unbalanced quotes: a string is never closed",
                    line=n,
                    col=1,
                    endCol=len(lines[-1]) + 1,
                    severity="error",
                )
            ]

        out: list[Diagnostic] = []
        lines = query.split("\n")
        for c in cmds:
            raw_cmd, *args = c["tokens"]
            C = raw_cmd.upper()
            ln = c["line"]
            line_text = lines[ln - 1] if 0 <= ln - 1 < len(lines) else ""
            idx_in_line = line_text.find(raw_cmd)
            col = (idx_in_line + 1) if idx_in_line >= 0 else 1

            if C in DENIED_CMDS:
                out.append(Diagnostic(
                    message=f"Command '{raw_cmd}' is disabled in the shared sandbox",
                    line=ln,
                    col=col,
                    endCol=col + len(raw_cmd),
                    severity="error",
                ))
                continue

            spec = REDIS_SPECS.get(C)
            if not spec:
                out.append(Diagnostic(
                    message=f"Unknown command '{raw_cmd}'",
                    line=ln,
                    col=col,
                    endCol=col + len(raw_cmd),
                    severity="error",
                ))
                continue

            usage, min_args, _, _ = spec
            if len(args) < min_args:
                out.append(Diagnostic(
                    message=f"Wrong number of arguments. Usage: {usage}",
                    line=ln,
                    col=col,
                    endCol=max(col + len(raw_cmd), len(line_text) + 1),
                    severity="error",
                ))
                continue

            if C in ("EVAL", "EVALSHA"):
                try:
                    nk = int(args[1])
                except ValueError:
                    out.append(Diagnostic(
                        message=f'numkeys must be an integer: {usage}',
                        line=ln,
                        col=col,
                        endCol=max(col + len(raw_cmd), len(line_text) + 1),
                        severity="error",
                    ))
                    continue
                if nk < 0 or nk > len(args) - 2:
                    out.append(Diagnostic(
                        message="numkeys cannot be negative or greater than the remaining arguments",
                        line=ln,
                        col=col,
                        endCol=max(col + len(raw_cmd), len(line_text) + 1),
                        severity="error",
                    ))
                    continue
                if C == "EVAL":
                    lua_err = _quick_lua_syntax_check(args[0])
                    if lua_err:
                        out.append(Diagnostic(
                            message=f"Lua: {lua_err}",
                            line=ln,
                            col=col,
                            endCol=max(col + len(raw_cmd), len(line_text) + 1),
                            severity="error",
                        ))
        return out

    async def _last_slowlog_ms(self, r: aioredis.Redis, prev_id: int | None) -> float | None:
        try:
            entries = await r.slowlog_get(5)
            if not entries:
                return None
            for ent in entries:
                eid = ent.get("id") if isinstance(ent, dict) else ent[0]
                dur_us = ent.get("duration") if isinstance(ent, dict) else ent[2]
                cmd_raw = ent.get("command") if isinstance(ent, dict) else ent[3]
                cmd_str = cmd_raw.decode() if isinstance(cmd_raw, bytes) else str(cmd_raw)
                if prev_id is not None and eid <= prev_id:
                    break
                if not cmd_str.upper().startswith(("SLOWLOG", "PING", "CONFIG")):
                    return round(max(0.001, float(dur_us) / 1000.0), 4)
        except Exception:
            return None
        return None

    async def _slowlog_top_id(self, r: aioredis.Redis) -> int | None:
        try:
            entries = await r.slowlog_get(1)
            if entries:
                ent = entries[0]
                return int(ent.get("id") if isinstance(ent, dict) else ent[0])
        except Exception:
            pass
        return None

    async def _drain_keyspace_events(
        self,
        pubsub: Any,
        prefix: str,
        existed_before: set[str],
    ) -> list[tuple[HlKind, str, str]]:
        """Drain pending keyspace notification messages -> [(kind, short_key, op), ...]."""
        # Small yield so Redis delivers local socket Pub/Sub notifications
        await asyncio.sleep(0.008)
        events: list[tuple[HlKind, str, str]] = []
        while True:
            msg = await pubsub.get_message(ignore_subscribe_messages=True, timeout=0.002)
            if not msg:
                break
            channel = str(msg.get("channel", ""))
            op = str(msg.get("data", "")).lower()
            # channel format: __keyspace@0__:sb:<sandbox>:<key>
            idx = channel.find(prefix)
            if idx < 0:
                continue
            short_key = channel[idx + len(prefix):]
            if short_key == "__init__":
                continue
            if op in DELETE_EVENTS:
                kind: HlKind = "delete"
                existed_before.discard(short_key)
            elif short_key not in existed_before:
                kind = "write"
                existed_before.add(short_key)
            else:
                kind = "update"
            events.append((kind, short_key, op))
        return events

    async def _run_lua_with_monitor(
        self,
        r: aioredis.Redis,
        raw_r: aioredis.Redis,
        C: str,
        rw_args: list[str],
        prefix: str,
    ) -> tuple[Any, float, list[tuple[str, list[str]]]]:
        """Execute EVAL / EVALSHA on real Redis while capturing `[0 lua]` inner calls via MONITOR."""
        lua_calls: list[tuple[str, list[str]]] = []
        mon_conn = self._client()
        prev_sl = await self._slowlog_top_id(r)
        try:
            async with mon_conn.monitor() as mon:
                # Start background reader task for MONITOR lines
                stop_ev = asyncio.Event()

                async def reader() -> None:
                    try:
                        while not stop_ev.is_set():
                            line = await asyncio.wait_for(mon.connection.read_response(), timeout=0.015)
                            if not line:
                                continue
                            s = line.decode("utf-8", errors="replace") if isinstance(line, bytes) else str(line)
                            parsed = _parse_monitor_lua_line(s, prefix)
                            if parsed:
                                lua_calls.append(parsed)
                    except (asyncio.TimeoutError, asyncio.CancelledError, Exception):
                        pass

                task = asyncio.create_task(reader())
                await asyncio.sleep(0.005)
                t0 = time.perf_counter()
                try:
                    reply = await raw_r.execute_command(C, *rw_args)
                finally:
                    wall_ms = round((time.perf_counter() - t0) * 1000.0, 4)
                    await asyncio.sleep(0.008)
                    stop_ev.set()
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):
                        pass
        except Exception as e:
            if isinstance(e, ResponseError):
                raise
            # Fallback if MONITOR is restricted: execute directly
            t0 = time.perf_counter()
            reply = await raw_r.execute_command(C, *rw_args)
            wall_ms = round((time.perf_counter() - t0) * 1000.0, 4)
        finally:
            await mon_conn.aclose()

        sl_ms = await self._last_slowlog_ms(r, prev_sl)
        return reply, (sl_ms if sl_ms is not None else max(0.001, wall_ms)), lua_calls

    async def execute(self, sandbox: str, query: str, explain_only: bool = False) -> AsyncIterator[ExecEvent]:
        try:
            cmds = split_commands(query)
        except CommandParseError as e:
            yield Error(message=str(e))
            return

        if not cmds:
            yield Error(message="Type a command, for example GET views:product:10")
            return

        prefix = _pfx(sandbox)
        async with self._client() as r, self._client(raw_replies=True) as raw_r:
            await self._ensure_seeded(r, sandbox)
            try:
                await r.config_set("notify-keyspace-events", "KEA")
                await r.config_set("slowlog-log-slower-than", "0")
            except RedisError:
                pass

            if explain_only:
                for c in cmds:
                    raw_cmd, *args = c["tokens"]
                    C = raw_cmd.upper()
                    spec = REDIS_SPECS.get(C)
                    detail = (
                        "Lua script runs atomically on the single-threaded event loop"
                        if C in ("EVAL", "EVALSHA")
                        else "Full keyspace scan"
                        if C in ("KEYS", "SCAN")
                        else "O(1) / O(log N) in-memory command"
                    )
                    yield Step(label=c["raw"][:60], ms=0.0, detail=detail)
                yield Step(label="Explain only: not executed", ms=0.0)
                yield Done(rowsExamined=0, rowsOut=0, locks="none", note="EXPLAIN describes the commands without running them.")
                return

            existed_keys = set(await self._list_sandbox_keys(r, sandbox))
            same = len(cmds) > 1 and len({c["raw"] for c in cmds}) == 1
            results: list[list[Any]] = []
            examined = 0
            scripted = False

            if same:
                yield Step(
                    label=f"{len(cmds)} clients send the same command at once",
                    ms=0.002,
                    detail="Redis runs one command at a time, so each one is atomic",
                )

            pubsub = r.pubsub()
            await pubsub.psubscribe(f"__keyspace@*__:{prefix}*")
            # Drain subscription confirmation
            await asyncio.sleep(0.005)
            while await pubsub.get_message(ignore_subscribe_messages=True, timeout=0.002):
                pass

            multi_queue: list[dict[str, Any]] | None = None

            try:
                for i, c in enumerate(cmds):
                    raw_cmd, *args = c["tokens"]
                    C = raw_cmd.upper()
                    if C in DENIED_CMDS:
                        yield Data(data=await self._snapshot_client(r, sandbox))
                        yield Error(message=f"ERR command '{raw_cmd}' is disabled in the shared sandbox")
                        return

                    short = (
                        re.sub(r"\s+", " ", c["raw"][:57]) + "…"
                        if len(c["raw"]) > 60
                        else c["raw"]
                    )
                    label = f"Client {chr(65 + i)}: {short}" if same else short

                    # MULTI / EXEC / DISCARD support
                    if C == "MULTI":
                        multi_queue = []
                        yield Step(label="MULTI", ms=0.002, detail="Start queuing commands for atomic batch execution")
                        results.append(["MULTI", "OK"])
                        continue
                    if C == "DISCARD":
                        multi_queue = None
                        yield Step(label="DISCARD", ms=0.002, detail="Discarded queued transaction commands")
                        results.append(["DISCARD", "OK"])
                        continue
                    if multi_queue is not None and C != "EXEC":
                        multi_queue.append(c)
                        yield Step(label=f"Queue: {short}", ms=0.001, detail="QUEUED until EXEC")
                        results.append([short, "QUEUED"])
                        continue
                    if C == "EXEC" and multi_queue is not None:
                        pipe = r.pipeline(transaction=True)
                        q_items = list(multi_queue)
                        multi_queue = None
                        read_keys: list[str] = []
                        for qc in q_items:
                            qraw, *qargs = qc["tokens"]
                            qC = qraw.upper()
                            q_rw, q_targets = _rewrite_args(qC, qargs, prefix)
                            q_spec = REDIS_SPECS.get(qC)
                            if q_spec and q_spec[2] == "read":
                                read_keys.extend(q_targets)
                            pipe.execute_command(qC, *q_rw)
                        t0 = time.perf_counter()
                        replies = await pipe.execute()
                        ms = round(max(0.002, (time.perf_counter() - t0) * 1000.0), 4)
                        ks_events = await self._drain_keyspace_events(pubsub, prefix, existed_keys)
                        examined += len(q_items)
                        yield Step(label=f"EXEC ({len(q_items)} commands)", ms=ms, detail="Ran queued commands back to back")
                        if ks_events:
                            yield Data(data=await self._snapshot_client(r, sandbox))
                            for kind, sk, _ in ks_events:
                                yield Touch(kind=kind, target="kv", ids=[sk])
                        if read_keys:
                            yield Touch(kind="read", target="kv", ids=list(dict.fromkeys(read_keys)))
                        clean_replies = [_strip_prefix(rep, prefix) for rep in replies]
                        results.append(["EXEC", show_reply(clean_replies)])
                        continue

                    try:
                        if C in ("EVAL", "EVALSHA"):
                            scripted = True
                            if len(args) < 2:
                                raise ResponseError(f"ERR wrong number of arguments for '{raw_cmd.lower()}' command")
                            try:
                                nk = int(args[1])
                            except ValueError:
                                raise ResponseError("ERR value is not an integer or out of range")
                            if nk < 0 or nk > len(args) - 2:
                                raise ResponseError("ERR Number of keys can't be greater than number of args")

                            keys = args[2: 2 + nk]
                            argv = args[2 + nk:]
                            sha = hashlib.sha1(args[0].encode("utf-8")).hexdigest() if C == "EVAL" else args[0]
                            rw_args, _ = _rewrite_args(C, args, prefix)

                            reply, total_ms, lua_calls = await self._run_lua_with_monitor(r, raw_r, C, rw_args, prefix)
                            ks_events = await self._drain_keyspace_events(pubsub, prefix, existed_keys)

                            comp_ms = round(max(0.001, total_ms * 0.25), 4)
                            yield Step(
                                label=(
                                    f"Compile Lua script (sha {sha[:7]})"
                                    if C == "EVAL"
                                    else f"Find cached script {sha[:7]}"
                                ),
                                ms=comp_ms,
                                detail=(
                                    "Cached by its SHA1 so EVALSHA can run it again without resending the code"
                                    if C == "EVAL"
                                    else "Only the 40-character hash was sent, not the script"
                                ),
                            )
                            yield Step(
                                label="Run script atomically",
                                ms=round(max(0.001, total_ms * 0.15), 4),
                                detail=(
                                    f"KEYS = [{', '.join(keys)}]  ARGV = [{', '.join(argv)}]. "
                                    "No other client runs anything until it returns"
                                ),
                            )

                            per_call_ms = round(
                                max(0.001, (total_ms * 0.55) / max(1, len(lua_calls))), 4
                            )
                            mutated_keys = {sk for _, sk, _ in ks_events}
                            for lcmd, largs in lua_calls:
                                examined += 1
                                fmt_args = "".join(f", '{a}'" for a in largs)
                                yield Step(
                                    label=f"redis.call('{lcmd}'{fmt_args})",
                                    ms=per_call_ms,
                                )
                                lspec = REDIS_SPECS.get(lcmd)
                                if lspec and lspec[2] == "read" and largs:
                                    yield Touch(kind="read", target="kv", ids=[largs[0]])

                            if not lua_calls:
                                examined += max(1, len(keys))

                            if ks_events:
                                yield Data(data=await self._snapshot_client(r, sandbox))
                                # Group consecutive touches by kind preserving order
                                for kind, sk, _ in ks_events:
                                    yield Touch(kind=kind, target="kv", ids=[sk])

                            # Any script key that was neither mutated nor already emitted via lua_calls
                            if not lua_calls:
                                read_only = [k for k in keys if k not in mutated_keys]
                                if read_only:
                                    yield Touch(kind="read", target="kv", ids=read_only)

                            clean_rep = _strip_prefix(reply, prefix)
                            yield Step(
                                label=f"Script returned {show_reply(clean_rep)}",
                                ms=round(max(0.001, total_ms * 0.05), 4),
                            )
                            results.append([short.replace("\n", " "), show_reply(clean_rep)])
                            continue

                        # Standard Redis command
                        rw_args, target_keys = _rewrite_args(C, args, prefix)
                        prev_sl = await self._slowlog_top_id(r)
                        t0 = time.perf_counter()

                        if C == "SCAN":
                            # Iterate full sandbox keyspace so non-matching keys in other sandboxes don't yield empty cursor batches
                            pat_idx = [x.upper() for x in rw_args].index("MATCH") + 1
                            match_pat = rw_args[pat_idx]
                            matched_full: list[str] = []
                            cur_scan: int | str = 0
                            while True:
                                cur_scan, batch = await r.scan(cursor=cur_scan, match=match_pat, count=500)
                                matched_full.extend(k for k in batch if k != prefix + "__init__")
                                if int(cur_scan) == 0:
                                    break
                            reply = ["0", sorted({k[len(prefix):] for k in matched_full})]
                        elif C == "KEYS":
                            raw_keys = await raw_r.execute_command("KEYS", *rw_args)
                            reply = sorted(
                                k[len(prefix):]
                                for k in raw_keys
                                if isinstance(k, str) and k.startswith(prefix) and k != prefix + "__init__"
                            )
                        else:
                            reply = await raw_r.execute_command(C, *rw_args)

                        wall_ms = round((time.perf_counter() - t0) * 1000.0, 4)
                        sl_ms = await self._last_slowlog_ms(r, prev_sl)
                        cmd_ms = sl_ms if sl_ms is not None else max(0.001, wall_ms)
                        ks_events = await self._drain_keyspace_events(pubsub, prefix, existed_keys)

                        all_sb_keys = sorted(existed_keys)
                        spec = REDIS_SPECS.get(C)
                        is_write = (spec and spec[2] == "write") or bool(ks_events)

                        if C in ("KEYS", "SCAN"):
                            examined += len(all_sb_keys)
                            detail = (
                                f"Walks all {len(all_sb_keys)} keys while blocking every other client"
                                if C == "KEYS"
                                else "Walks keys in small batches between other commands"
                            )
                        elif C == "SCRIPT":
                            examined += 1
                            detail = "Stored in the script cache under its SHA1"
                        elif is_write:
                            examined += max(1, len(target_keys))
                            detail = "Applied in memory; appended to the AOF in the background"
                        else:
                            examined += max(1, len(target_keys))
                            detail = "Hash table lookup, O(1)"

                        yield Step(label=label, ms=cmd_ms, detail=detail)

                        if ks_events or (C == "DEL" and target_keys):
                            yield Data(data=await self._snapshot_client(r, sandbox))
                            if ks_events:
                                for kind, sk, _ in ks_events:
                                    yield Touch(kind=kind, target="kv", ids=[sk])
                            elif C == "DEL":
                                # Key didn't exist, still show attempted delete target if any
                                pass
                        elif C in ("KEYS", "SCAN"):
                            if all_sb_keys:
                                yield Touch(kind="scan", target="kv", ids=all_sb_keys)
                            hit_keys = reply[1] if C == "SCAN" else reply
                            if hit_keys:
                                yield Touch(kind="read", target="kv", ids=list(hit_keys))
                        elif target_keys:
                            yield Touch(kind="read", target="kv", ids=target_keys)

                        clean_rep = _strip_prefix(reply, prefix)
                        results.append([short, show_reply(clean_rep)])

                    except RedisError as e:
                        # Partial Lua changes before error remain in Redis (no rollback in Redis!) — refresh snapshot!
                        await self._drain_keyspace_events(pubsub, prefix, existed_keys)
                        yield Data(data=await self._snapshot_client(r, sandbox))
                        yield Error(message=_clean_redis_err(e))
                        return
            finally:
                try:
                    await pubsub.punsubscribe()
                    await pubsub.aclose()
                except Exception:
                    pass

            yield Result(columns=["command", "reply"], rows=results)
            yield Done(
                rowsExamined=examined,
                rowsOut=len(results),
                locks=(
                    "none: the whole script ran without interruption"
                    if scripted
                    else "none: commands run one at a time"
                ),
                note=(
                    "A Lua script is atomic: no other command can run between its redis.call()s, so check-then-act logic is safe."
                    if scripted
                    else "No lost update: each command finished before the next one started."
                    if same
                    else "Everything lives in memory, so commands take microseconds."
                ),
            )


def _clean_redis_err(e: BaseException) -> str:
    msg = str(e).strip()
    if isinstance(e, NoScriptError) or "No matching script" in msg:
        return msg if msg.startswith("NOSCRIPT") else f"NOSCRIPT {msg}"
    if not msg.startswith(("ERR", "WRONGTYPE", "NOSCRIPT", "BUSY", "READONLY", "EXECABORT")):
        return f"ERR {msg}"
    return msg


def _quick_lua_syntax_check(script: str) -> str | None:
    """Lightweight static check for unclosed strings/parens/blocks in Lua scripts during editor validation."""
    # Strip strings and comments while tracking parens/brackets and block keywords
    i, n = 0, len(script)
    parens: list[str] = []
    blocks = 0
    tokens: list[str] = []
    while i < n:
        c = script[i]
        if c == "-" and i + 1 < n and script[i + 1] == "-":
            j = script.find("\n", i + 2)
            i = n if j < 0 else j + 1
            continue
        if c in ("'", '"'):
            q = c
            i += 1
            closed = False
            while i < n:
                if script[i] == "\\" and i + 1 < n:
                    i += 2
                    continue
                if script[i] == q:
                    closed = True
                    i += 1
                    break
                if script[i] == "\n":
                    return "unfinished string in Lua script"
                i += 1
            if not closed:
                return "unfinished string in Lua script"
            continue
        if c in "([{":
            parens.append(c)
            i += 1
            continue
        if c in ")]}":
            expect = {")": "(", "]": "[", "}": "{"}[c]
            if not parens or parens[-1] != expect:
                return f"unexpected '{c}'"
            parens.pop()
            i += 1
            continue
        if c.isalpha() or c == "_":
            j = i
            while j < n and (script[j].isalnum() or script[j] == "_"):
                j += 1
            tokens.append(script[i:j])
            i = j
            continue
        i += 1
    if parens:
        return f"unclosed '{parens[-1]}'"
    for t in tokens:
        if t in ("function", "if", "for", "while"):
            # `for` / `while` carry `do`, so only count `function`, `if`, `do`, `repeat`
            if t in ("function", "if"):
                blocks += 1
        elif t == "do":
            # `while ... do` or `for ... do` or standalone `do`
            blocks += 1
        elif t == "repeat":
            blocks += 1
        elif t in ("end", "until"):
            blocks -= 1
            if blocks < 0:
                return f"unexpected '{t}' without matching block"
    if blocks > 0:
        return "'end' expected to close Lua block"
    return None


adapter = RedisAdapter()
