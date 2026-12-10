# Query-language video series: storylines

## Series format (all three storylines)

- **One film per query language, 10 films:** SQL, MQL, Redis + Lua, Cypher, CQL, Timescale SQL, pgvector SQL, Elasticsearch Query DSL, CockroachDB SQL, PostGIS SQL.
- **One chapter per query type:** read, filter, insert, update, delete, relationships, aggregate, index, transactions, scripting. Each chapter runs 20–25 s, so a film is about 2.5–4 min.
- **Shared examples:** every example comes from `frontend/src/learn/content.ts`, so the video and the Learn tab always show the same queries.
- **Shared kit:** a series kit built like `_kafka-kit` generates the films from that data. 1920×1080, 30 fps.
- **Same look as the "Database types" film:** ground #07060B → #1B0D25, Outfit + IBM Plex Mono, lilac labels, mint for matches, coral for the key result.

## A. One shop, one question at a time (recommended: the viewer always knows why the query exists)

- **Device:** a worked example. **Form:** one frame that rebuilds.
- **What you see:** the same little shop (customers, products, orders) is the home stage. Each chapter starts as a plain-English question, the query types itself line by line beside the data, and the rows it touches light up. The answer lands in coral.
- **First 2 s:** the shop's three tables already on screen. The question "Which products cost less than 60?" writes itself across the top.
- **Beats:** question → query types itself → data reacts (scan, read, lock, write) → result lands → one-line rule ("WHERE keeps only matching rows") → next chapter card.
- **Look:** code panel on the left, live data on the right, chapter rail across the top.
- **Sound:** Kokoro narration (free, runs locally), with the series music bed underneath.

## B. Translate the sentence

- **Device:** type carries the argument. **Form:** match cuts.
- **What you see:** an English sentence morphs word by word into the query: "show me" becomes SELECT, "only those" becomes WHERE, "biggest first" becomes ORDER BY … DESC. You learn the grammar as a translation.
- **First 2 s:** "Show me cheap products, cheapest first" in big type, with each phrase sliding into its keyword.
- **Beats:** sentence → phrase-to-keyword match cuts → full query → result table snaps in → next sentence.
- **Look:** giant kinetic type on flat violet fields, keywords in lilac, values in mint.
- **Sound:** music only, cut on the beat.

## C. Inside the engine (bold)

- **Device:** the object is the explanation. **Form:** a flight through one world.
- **What you see:** the query becomes a physical token that travels through the database: parser, planner, index tree, data pages, lock table, WAL. Each query type takes a different route: an index jump versus a full scan, a lock, a log write.
- **First 2 s:** the camera is already inside a B-tree, with a query token dropping from the root to a leaf.
- **Beats:** query enters → route through the engine → what was touched → result exits → syntax recap.
- **Look:** a dark machine-room world drawn from the engine's real parts.
- **Sound:** narration plus mechanical sound effects for each stage.
