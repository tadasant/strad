---
title: Diet tracker
description: strad's own macro diary — protein, carbs, fat and alcohol by day and meal, against a dated goal, kept in a Google Sheet the server reaches through flow-through with no credential of its own.
---

A low-friction macro diary: **protein, carbs, fat and alcohol**, logged into
breakfast, lunch, dinner and snack, judged against a goal. kcal is always derived
(4 P + 4 C + 9 F + 7 A) and is never an input or a goal of its own. The server
is strad's own, `servers/diet-tracker`, served at `/diet-tracker` in the bundle
image. It is single-user.

Its data is a **Google Sheet**, and the server holds no credential for it. It
reads and writes the sheet by calling a `google-sheets` slug through core's
[flow-through](/servers/flow-through/) endpoint, so the Google token stays in the
container it already lives in. It is the first flow-through source in the public
bundle image.

:::caution
A flow-through grant is held by the whole component, and `bundle` hosts
third-party servers. Any of them could read or append to the one pinned
spreadsheet. See [limitations](/limitations/) #177.
:::

A UI (an MCP App at `ui://diet-tracker/app`) is planned and not built yet. What
exists is the tool surface it will sit on.

## Tools

Four reads and three writes. Every write is an **append**: nothing rewrites a row
in place.

| Tool             | Kind  | What it does                                                                                                                                                  |
| ---------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_day`        | read  | One day: entries by slot, the goal in force, totals, what is left, the current slot, and per-slot suggestions. `include_library` adds the whole library.     |
| `get_log`        | read  | A range of up to 366 days: each day's totals, the goal in force on **that** day, the delta against it, and within-goal per macro; a summary. One call a week. |
| `search_library` | read  | The diary's own foods, drinks and recipes, by name or brand, ordered by how often and how recently they are logged, each with the amount last used.           |
| `log_entries`    | write | Log `items` (a `food_id`, a `recipe_id` or a `quick` set of macros) into one slot, or `copy_from` another day's slot. Idempotent on each item's `id`.        |
| `update_entry`   | write | Change an entry's amount, unit, slot, date, macros or note; delete it, or undo a delete. Each change is a new revision.                                       |
| `save_food`      | write | Add a food, drink or restaurant item, or edit one by `id`. Macros are per serving; `serving_grams` lets it be logged by weight. `archived` hides it.           |
| `set_goal`       | write | Set the daily goal in grams from a date onward. Earlier days keep the goal they had. Alcohol is a ceiling.                                                    |

`search_library` searches only what the diary has saved. Finding a new food is a
nutrition database's job: look it up with [nutrition-facts](/servers/nutrition-facts/)
and add it with `save_food`.

### Suggestions

`get_day` gives each slot two kinds of one-tap suggestion:

- **Repeat** — the most recent earlier day in the last seven with that slot
  logged, as a list of items with the day's slot totals.
- **Usuals** — up to six items logged in that slot over the last 56 days, ranked
  by Σ 0.5^(age in days / 14), each at the amount it was last logged at, minus
  anything already logged in that slot today and anything archived.

Re-logging one is a `log_entries` call with its `ref_id` as the `food_id` or
`recipe_id`. Leave `amount` out and the item is logged at its last amount.

### Within goal

`get_log` calls a day within goal on protein, carbs and fat when the total is
within 10% of that day's goal, and on alcohol when it is at or under the
ceiling. A day with nothing logged is a gap, `logged: false`, with no delta and
no verdict, and it is left out of the averages.

## Storage

Two stores behind one interface, picked by `DIET_TRACKER_STORE`:

- **`sheet`** (the default) — the Google Sheet.
- **`memory`** — process memory. A restart or a deploy empties it, and every tool
  result says `durable: false`. Staging runs this, because staging has no
  `google-sheets` slug to reach.

### The sheet

Six tabs. The server creates any that are missing, writes a missing header, and
adds a missing column at the right-hand end of a header. It never moves or
renames a column, and it finds every column by its header text, so a person can
reorder them: every append re-reads the header row first and writes in the
order the sheet has then.

| Tab                 | Holds                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `Entries`           | the diary, as an append-only log: `id`, `rev`, date, slot, what was logged, a macro snapshot  |
| `Foods`             | the library: per-serving macros, serving label and size, source, `archived`                     |
| `Recipes`           | recipes with per-serving macros. Read for the library; nothing writes it yet                    |
| `RecipeIngredients` | created for the recipe phase; nothing reads or writes it yet                                    |
| `Goals`             | dated goals: `effective_from` and the four grams                                                |
| `Meta`              | `schema_version`                                                                                |

**The fold.** In `Entries`, an id's highest `rev` wins. A delete is a row with
`deleted` true at a higher rev, and an undo is a row above that. Two rows with
the same id and rev — a retried append — fold to one, the later `written_at`.
In `Foods` the latest `updated_at` for an id wins, and in `Goals` the latest
`set_at` for an `effective_from`. Ties go by timestamp rather than row order
because row order is not reliable: Sheets appends after the table it finds
under the header, and a row a person has cleared ends that table, so a later
append can land above older rows. An entry's macros are a snapshot taken when
it was logged, so editing a food never changes the past.

**Reads are bounded.** The folded state is cached in process memory. A call
reads only the `Entries` rows below the last one it has seen. The whole sheet is
read again on a cold start, every 15 minutes, or when `get_day` is called with
`reload: true`. A hand edit to a row already read shows up at the next full
read; an appended row shows up on the next call.

**Values.** Rows are written `RAW`, so a date stays the text `2026-11-30`. A
date a person types into the sheet becomes a date value, and the server reads
both. Reads ask for unformatted values.

**No FatSecret value is ever stored.** FatSecret's terms let its values be kept
for 24 hours at most, so `save_food` refuses a `source` that names FatSecret.

## Configuration

| Variable                      | Default                           | Means                                                                                              |
| ----------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `DIET_TRACKER_STORE`          | `sheet`                           | `sheet` or `memory`                                                                                |
| `DIET_TRACKER_SPREADSHEET_ID` | —                                 | the **bare** spreadsheet id, never a URL: the grant pins `spreadsheet_id` to exactly this string |
| `DIET_TRACKER_SHEETS_SLUG`    | `google-sheets-tadas-tadasant-rw` | the slug the grant reaches                                                                         |
| `DIET_TRACKER_TZ`             | `America/Los_Angeles`             | the time zone "today" and the current slot are worked out in, when a call gives no date            |

`STRAD_CORE_URL` and `STRAD_INTERNAL_TOKEN` are not configured by hand: core
puts both on every bundle container, and the bundle host passes them through to
this mount. With the sheet store and any of the three missing, the mount is
degraded, its tools still list, and every call names the missing variable.

The slug, with the grant that makes the sheet store work:

```yaml
- slug: diet-tracker
  kind: supplementary-image
  image: ghcr.io/tadasant/strad-bundle:latest
  bundle: bundle
  path: /diet-tracker
  entitlements: [admin]
  env:
    DIET_TRACKER_SPREADSHEET_ID: "<bare id>"
    DIET_TRACKER_SHEETS_SLUG: google-sheets-you-rw
  reaches:
    - slug: google-sheets-you-rw
      tools: [get_sheet_values, append_sheet_rows, update_sheet_values, add_sheet]
      pin: { spreadsheet_id: "<bare id>" }

- slug: google-sheets-you-rw
  # …its usual fields…
  reachableFrom: [diet-tracker]
```

`update_sheet_values` writes header rows only, and `add_sheet` creates the six
tabs on first use. Both are in the grant because the server sets up its own
sheet.

The reads use `get_sheet_values` with `format: "json"`.
`batch_get_sheet_values` would be one call instead of six, but it returns a
markdown table that it may truncate, which cannot be parsed back into cells
safely.

## Limits

See [limitations](/limitations/) #177:

- the grant is held by the whole `bundle` component, which hosts third-party
  code;
- staging's diary is in memory and is not durable;
- the sheet path has met only a fake of core's reach endpoint.
