// Real Lua 5.3 (fengari, pure JS) with the Redis scripting API:
// KEYS, ARGV, redis.call, redis.pcall, redis.status_reply, redis.error_reply.
// Value conversion follows Redis: integers <-> numbers, nil <-> false,
// arrays <-> tables, and Lua numbers are truncated to integers on return.
// @ts-ignore no types shipped
import * as fengari from 'fengari-web'
import type { Reply } from './redis'

const F: any = (fengari as any).lua ? fengari : (fengari as any).default
const { lua, lauxlib, lualib, to_luastring, to_jsstring } = F

type Call = (cmd: string, args: string[]) => Reply

function pushReply(L: any, r: Reply) {
  if (r === null) lua.lua_pushboolean(L, false)
  else if (typeof r === 'number') lua.lua_pushinteger(L, r)
  else if (Array.isArray(r)) {
    lua.lua_createtable(L, r.length, 0)
    r.forEach((x, i) => { pushReply(L, x); lua.lua_rawseti(L, -2, i + 1) })
  } else lua.lua_pushstring(L, to_luastring(String(r)))
}

function readValue(L: any, idx: number, depth = 0): Reply {
  const t = lua.lua_type(L, idx)
  if (t === lua.LUA_TNUMBER) return Math.trunc(lua.lua_tonumber(L, idx))
  if (t === lua.LUA_TSTRING) return to_jsstring(lua.lua_tolstring(L, idx))
  if (t === lua.LUA_TBOOLEAN) return lua.lua_toboolean(L, idx) ? 1 : null
  if (t === lua.LUA_TTABLE && depth < 8) {
    const abs = lua.lua_absindex(L, idx)
    lua.lua_getfield(L, abs, to_luastring('err'))
    if (lua.lua_type(L, -1) === lua.LUA_TSTRING) { const e = to_jsstring(lua.lua_tolstring(L, -1)); lua.lua_pop(L, 1); throw new Error(e) }
    lua.lua_pop(L, 1)
    lua.lua_getfield(L, abs, to_luastring('ok'))
    if (lua.lua_type(L, -1) === lua.LUA_TSTRING) { const s = to_jsstring(lua.lua_tolstring(L, -1)); lua.lua_pop(L, 1); return s }
    lua.lua_pop(L, 1)
    const out: Reply[] = []
    for (let i = 1; ; i++) {
      lua.lua_rawgeti(L, abs, i)
      if (lua.lua_isnil(L, -1)) { lua.lua_pop(L, 1); break }
      out.push(readValue(L, -1, depth + 1))
      lua.lua_pop(L, 1)
    }
    return out
  }
  return null
}

function argsOf(L: any): { cmd: string; args: string[] } {
  const n = lua.lua_gettop(L)
  if (n < 1) lauxlib.luaL_error(L, to_luastring('Please specify at least one argument for redis.call()'))
  const parts: string[] = []
  for (let i = 1; i <= n; i++) {
    const t = lua.lua_type(L, i)
    if (t === lua.LUA_TNUMBER) parts.push(String(lua.lua_tonumber(L, i)))
    else if (t === lua.LUA_TSTRING) parts.push(to_jsstring(lua.lua_tolstring(L, i)))
    else lauxlib.luaL_error(L, to_luastring('Lua redis() command arguments must be strings or integers'))
  }
  return { cmd: parts[0], args: parts.slice(1) }
}

export function runLua(script: string, keys: string[], argv: string[], call: Call | null): { value: Reply; error?: string; compileError?: string } {
  const L = lauxlib.luaL_newstate()
  lualib.luaL_openlibs(L)
  const status = lauxlib.luaL_loadstring(L, to_luastring(script))
  if (status !== lua.LUA_OK) {
    const msg = to_jsstring(lua.lua_tolstring(L, -1)).replace(/^\[string ".*?"\]/, 'user_script')
    return { value: null, compileError: msg, error: `ERR Error compiling script: ${msg}` }
  }
  if (!call) return { value: null }
  const setArr = (name: string, xs: string[]) => {
    lua.lua_createtable(L, xs.length, 0)
    xs.forEach((x, i) => { lua.lua_pushstring(L, to_luastring(x)); lua.lua_rawseti(L, -2, i + 1) })
    lua.lua_setglobal(L, to_luastring(name))
  }
  setArr('KEYS', keys)
  setArr('ARGV', argv)
  lua.lua_createtable(L, 0, 4)
  lua.lua_pushcfunction(L, (L: any) => {
    const { cmd, args } = argsOf(L)
    let r: Reply
    try { r = call(cmd, args) } catch (e: any) { return lauxlib.luaL_error(L, to_luastring(String(e.message))) }
    pushReply(L, r)
    return 1
  })
  lua.lua_setfield(L, -2, to_luastring('call'))
  lua.lua_pushcfunction(L, (L: any) => {
    const { cmd, args } = argsOf(L)
    try { pushReply(L, call(cmd, args)) } catch (e: any) {
      lua.lua_createtable(L, 0, 1); lua.lua_pushstring(L, to_luastring(String(e.message))); lua.lua_setfield(L, -2, to_luastring('err'))
    }
    return 1
  })
  lua.lua_setfield(L, -2, to_luastring('pcall'))
  lua.lua_pushcfunction(L, (L: any) => { lua.lua_createtable(L, 0, 1); lua.lua_pushvalue(L, 1); lua.lua_setfield(L, -2, to_luastring('ok')); return 1 })
  lua.lua_setfield(L, -2, to_luastring('status_reply'))
  lua.lua_pushcfunction(L, (L: any) => { lua.lua_createtable(L, 0, 1); lua.lua_pushvalue(L, 1); lua.lua_setfield(L, -2, to_luastring('err')); return 1 })
  lua.lua_setfield(L, -2, to_luastring('error_reply'))
  lua.lua_setglobal(L, to_luastring('redis'))
  // The script chunk is still on the stack under the redis table setup; call it.
  const rc = lua.lua_pcall(L, 0, 1, 0)
  if (rc !== lua.LUA_OK) {
    const msg = to_jsstring(lua.lua_tolstring(L, -1) ?? to_luastring('error')).replace(/^\[string ".*?"\]/, 'user_script')
    return { value: null, error: `ERR ${msg}` }
  }
  try { return { value: readValue(L, -1) } } catch (e: any) { return { value: null, error: e.message } }
}

/** SHA1 hex digest, as Redis uses for script ids. */
export function sha1(msg: string): string {
  const bytes = new TextEncoder().encode(msg)
  const ml = bytes.length * 8
  const withPad = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6)
  withPad.set(bytes); withPad[bytes.length] = 0x80
  const dv = new DataView(withPad.buffer)
  dv.setUint32(withPad.length - 4, ml >>> 0); dv.setUint32(withPad.length - 8, Math.floor(ml / 2 ** 32))
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0
  const w = new Uint32Array(80)
  for (let o = 0; o < withPad.length; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4)
    for (let i = 16; i < 80; i++) { const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = (x << 1) | (x >>> 31) }
    let a = h0, b = h1, c = h2, d = h3, e = h4
    for (let i = 0; i < 80; i++) {
      const [f, k] = i < 20 ? [(b & c) | (~b & d), 0x5a827999] : i < 40 ? [b ^ c ^ d, 0x6ed9eba1] : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc] : [b ^ c ^ d, 0xca62c1d6]
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0
  }
  return [h0, h1, h2, h3, h4].map(x => (x >>> 0).toString(16).padStart(8, '0')).join('')
}
