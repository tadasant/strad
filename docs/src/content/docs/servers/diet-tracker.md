---
title: Diet tracker
description: strad's own macro diary — protein, carbs, fat and alcohol by day and meal, against a dated goal, plus a body log of weigh-ins, tape measurements and progress-photo links — kept in a Google Sheet the server reaches through flow-through with no credential of its own.
---

A low-friction macro diary: **protein, carbs, fat and alcohol**, logged into
breakfast, lunch, dinner and snack, judged against a goal. kcal is always derived
(4 P + 4 C + 9 F + 7 A) and is never an input or a goal of its own. The server
is strad's own, `servers/diet-tracker`, served at `/diet-tracker` in the bundle
image. It is single-user. Beside the diary it keeps a [body log](#the-body-log):
weigh-ins, body fat, tape measurements and links to weekly progress photos.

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

It ships its own phone-first [app](#the-app), which a person opens at
`/apps/diet-tracker` on the console. Agents use the same tools the app does.

A food that is not in the library yet comes from the [food database](#the-food-database):
[nutrition-facts](/servers/nutrition-facts/), reached the same way, through a
second flow-through grant. Recipes come from the Cooking Journal, a Notion page
read through a third, and are computed through the same food database
([recipes](#recipes)).

## Tools

Seven reads and eleven writes. Every write is an **append**: nothing rewrites a
row in place.

| Tool             | Kind  | What it does                                                                                                                                                  |
| ---------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_day`        | read  | One day: entries by slot, the goal in force, totals, what is left, the current slot, and per-slot suggestions. `include_library` adds the whole library. Names the app. |
| `get_log`        | read  | A range of up to 366 days: each day's totals, the goal in force on **that** day, the delta against it, and within-goal per macro; a summary (below). One call a week, 90 days for Trends, up to 366 for Progress. |
| `search_library` | read  | The diary's own foods, drinks and recipes, by name or brand, ordered by how often and how recently they are logged, each with the amount last used.           |
| `log_entries`    | write | Log `items` (a `food_id`, a `recipe_id` or a `quick` set of macros) into one slot, or `copy_from` another day's slot. Idempotent on each item's `id`.        |
| `update_entry`   | write | Change an entry's amount, unit, slot, date, macros or note; delete it, or undo a delete. Each change is a new revision.                                       |
| `save_food`      | write | Add a food, drink or restaurant item, or edit one by `id`. Macros are per serving; `serving_grams` lets it be logged by weight. `archived` hides it.           |
| `set_goal`       | write | Set the daily goal in grams from a date onward. Earlier days keep the goal they had. Alcohol is a ceiling.                                                    |
| `search_food_database` | read, app | USDA and MenuStat hits for a query, in the four macros on the source's own basis. `include_fatsecret` adds FatSecret's, read-only. |
| `estimate_food` | read, app | A database food's portions (`food_id`), or an estimate for a named food (`name`) or a menu item (`restaurant`, `item`, `size`). Writes nothing. |
| `get_recipe` | read | A recipe: per-serving and total macros, servings and whether they are confirmed, its status, and every ingredient line with its USDA match, grams, macros, flags and override. |
| `sync_recipes` | write | Read the Cooking Journal (one fetch) and compute the recipes whose ingredient lines changed, five per call; `remaining` says how many wait. `recompute`: `"partial"` or ids. |
| `save_recipe` | write | Servings (which confirms them), name, archive, and per-line overrides: `grams`, a USDA `matched_id`, the `macros` outright, `excluded`, or `clear`. Without `id`, a recipe by hand from `name` and `ingredients`. |
| `get_body` | read | The body log over up to 366 days: each recorded day's weight, body fat, tape measurements and photo poses, every week's average weight and change, and a summary. |
| `log_measurements` | write | Weigh-ins (kg or lb), body fat (%), and tape measurements (cm or in), each with an optional time. Idempotent on each reading's `id`. |
| `log_photos` | write | Progress photos by link — front, side or back. Never image bytes. Idempotent on each photo's `id`. |
| `update_body_entry` | write | Change a measurement's value, unit, time, date or note, or a photo's pose, link, date or note; delete either, or undo a delete. Each change is a new revision. |
| `import_scale_readings` | write | A smart scale's weigh-ins and body fat from a device feed, each with its own timestamp. Idempotent on source, metric and instant; a bad reading is rejected alone. See [a device feed](#a-device-feed). |
| `sync_scale` | write | Pull the smart scale's weigh-ins into the body log now; `get_body` does the same on read. Only what the scale produced; idempotent. See [the scale](#the-scale). |

`search_library` searches only what the diary has saved. The two database tools
carry `_meta.ui.visibility: ["app"]`: they are the app's way into
nutrition-facts. strad's `/mcp` still lists them, and they only read, but an
agent does better with nutrition-facts itself and its full evidence, then
`save_food`.

## The food database

`search_food_database` and `estimate_food` call the `nutrition-facts` slug
through core's flow-through endpoint, as this server, with four of its read
tools: `search_foods`, `get_food`, `estimate_components` and
`estimate_restaurant_item`. Each call is one reach call, and nothing is cached.
nutrition-facts reports no alcohol, so its macros always have `alcohol_g: 0`;
drinks come from the presets.

- **Search.** USDA and MenuStat hits, best match first, each with protein,
  carbs and fat on the source's own basis (`per`: "100 g", "1 item").
- **Pick.** `estimate_food {food_id}` returns the food's portions, each with its
  grams and macros, "100 g" first when the source publishes a weight. A MenuStat
  item usually has no weight, so it is its own portion.
- **Estimate.** `{name, quantity, unit}` or `{restaurant, item, size}`. The
  `expected` macros are the best USDA or MenuStat candidate's, preferring the
  chain's own menu for a restaurant. The low–high range spans the USDA and
  MenuStat candidates in range, with nutrition-facts' kitchen buffer on fat's
  high. nutrition-facts gives one candidate per source, so the range is often a
  single number, and the app shows a range only where there is one. When no
  chain item matches, or only FatSecret's does, the estimate is USDA's generic
  dish, flagged `independent_restaurant_estimate`. A database error (an unknown
  id, say) comes back as "The food database said: …", not as a missing grant.

### FatSecret is evidence, never data

FatSecret's terms let its values be kept for 24 hours at most, and a diary
keeps everything. So:

- FatSecret results come back in their own `fatsecret` block, marked
  `loggable: false`, with the attribution its Basic tier requires: "Powered by
  fatsecret Platform API", linking to `https://platform.fatsecret.com`. The app
  shows that link under every FatSecret row.
- `estimate_food` refuses a FatSecret id, and works out an estimate from USDA
  and MenuStat candidates only — never from nutrition-facts' own range, which
  may include FatSecret's numbers.
- Every row a store is asked to append is refused if its id, `ref_id` or
  `source` names FatSecret, whichever tool built it. `save_food` says so first.

A person can still read a FatSecret number and type it into Quick add. That is
their entry, saved as `manual`.

## Recipes

The Cooking Journal is one Notion page. `sync_recipes` reads it with **one**
`notion-fetch`, through a flow-through grant onto the Notion slug with the
page id pinned, and parses it by rule (`servers/diet-tracker/shared/src/journal.ts`):

- **A recipe is a top-level toggle**, a `<details>` block or a toggle heading.
  Its name is the toggle's title with a leading date ("2026-10-12", "Nov 2",
  "11/20/26") and a leading people prefix stripped. The people rule is narrow
  on purpose: `w/ Alex -`, or names joined by `&`, `and`, `+` or a comma that
  include "me" or "us" ("Sam & me:"). "Sam & Alex: Tacos" keeps its prefix, and
  "Rice and Beans: weeknight version" stays whole. A toggle with no ingredient
  list is skipped and reported.
- **Its ingredients** are the list after a line reading "Ingredients" (bold, a
  heading, a colon or not), sub-lists included. A short line ending in a colon
  between items ("**For the sauce:**") is a sub-heading and the list goes on.
  The list ends at the first other line, or where bullets give way to numbered
  steps.
- **Servings** come from "Serves 6", "Recipe for 4", "feeds 8" or "8 servings"
  outside the ingredient list, else 4. The recipe stays `needs_review` until a
  person confirms them once. While it is unconfirmed, a servings change in the
  journal is taken on the next sync with no lookup.
- **Its id is a hash of its name.** Renaming a recipe in the journal makes a new
  one; the old one stays in the library, and the sync reports it under
  `not_in_journal` until it is archived.

**Cheap when nothing changed.** Each recipe stores a SHA-256 of its normalised
ingredient lines as last computed. A recipe whose lines hash the same costs
nothing, so a sync with no change to any ingredient list is the one fetch, and
an edit to the steps or notes computes nothing. A changed line recomputes that
recipe only. At most five recipes compute per call. A recipe nutrition-facts
refuses is reported under `failed` and skipped, so the others still compute,
and the next sync tries it again.

**Computing a recipe** is one `estimate_components` call (25 lines per call) with
every line that can be measured, `kind: "ingredient"`. Each line takes its best
**USDA** candidate. MenuStat is a chain's menu, not an ingredient, and
FatSecret's values cannot be kept. Lines are parsed by rule ("1 (14 oz) can
crushed tomatoes" is 14 oz; "1 1/2 tbsp", "½ cup", "2-3 carrots" and "1 kg" all
read, and so do "2 Tbsp", "1 lb." and "2 cups (480 ml) stock". "4 tortillas,
for serving" is four tortillas.)

- A line nutrition-facts has no USDA match for, or a line with no amount ("a
  handful of cilantro"), is flagged **`unresolved`**, counts as zero, and makes
  the recipe **`partial`**: "1 of 4 ingredients unresolved". It is never a silent
  zero.
- "Black pepper to taste" and "a pinch of salt" are flagged `to_taste` and count
  as zero on purpose.
- Alcohol is 0 unless a line's macros are overridden.

**Overrides.** `save_recipe`'s per-line fixes, `grams`, `matched_id` (USDA only),
`macros` or `excluded`, are kept on the line, by its text, and carried into every
recompute while the line reads the same. Edit the line in the journal and its fix
no longer applies. An override recomputes that recipe from its stored lines, one
call, without fetching the journal. A servings change makes no call at all.

Logging a recipe portion reads the per-serving macros from the library, so it
calls nothing. Good Eggs products are not used: Good Eggs publishes nutrition
only for its own kitchen's products.

**FatSecret's budget.** nutrition-facts' `estimate_components` always asks
FatSecret too, and this server throws FatSecret's answer away. A first sync of a
large journal spends that shared daily budget: roughly two FatSecret calls per
ingredient line, cached for 23 hours.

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

Its `summary`:

| Field                         | Is                                                                                                   |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| `days_logged`, `days_unlogged` | how many days have an entry, and how many are gaps                                                   |
| `average_per_logged_day`      | the four macros and kcal, averaged over logged days only                                             |
| `days_within_goal`, `percent_within_goal` | per macro, over the days judged (logged, with a goal in force)                           |
| `average_per_judged_day`, `average_goal_per_judged_day` | intake and goal averaged over the judged days only, so a goal that changed mid-range is weighed day by day and a day before any goal is in neither |
| `average_delta_vs_goal`       | intake against goal over the judged days: like for like                                              |
| `logging_streak` | the run of logged days ending at `to`, followed back past `from`; when `to` is today with nothing logged yet, the run ends the day before |

## The body log

Weekly check-ins need more than macros: daily weight, an occasional tape
measurement, and a front, side and back photo each week. They live in the same
sheet, in two more tabs, and follow the diary's rules: append-only, an id's
highest `rev` wins, nothing invented.

**Measurements.** `log_measurements` takes readings of `weight` (kg or lb),
`body_fat` (percent) and seven tape measurements — `waist`, `hips`, `chest`,
`neck`, `arm`, `thigh`, `calf` — in cm or in. The unit is required wherever
there is a choice, and a value is stored in the unit it was given in, never
converted. `time` is the local time of the reading, `HH:MM`, and is left empty
when nobody said. `source` says where the numbers came from (`scale`, for a
reading off a smart scale; `manual` by default).

```json
{
  "readings": [
    { "metric": "weight", "value": 82.4, "unit": "kg", "time": "07:10" },
    { "metric": "body_fat", "value": 18.2 }
  ],
  "source": "scale"
}
```

**Photos.** `log_photos` records a photo by its **link**: `{pose, link}`, with
`pose` front, side or back and an `https` link to wherever the image is, such as
its Google Drive link. The sheet never holds image bytes, and the server never
opens the link. Upload the photos first, then record them. A week's set is
**complete** when it has all three poses.

**Reading it back.** `get_body {from, to}` answers the weekly check-in in one
call:

- `days` lists only days with something recorded. A day's `weight` is the
  **mean** of its weigh-ins, and every reading is listed under `records` with
  its time and id, so the morning weigh-in is there for a reader who wants it.
- `weeks` lists every week the range touches, empty ones included, so a missed
  week shows as one. `average_weight` is the mean of the week's **daily**
  weights, so a day weighed three times counts once. `change_vs_previous_week`
  is against the last earlier week in the range that had a weigh-in. Each week
  carries the latest of each tape measurement, average body fat, and `photos`:
  `{front, side, back, complete, count}`. A week the range cuts is `partial`.
- `summary` has the first and last weight and the change between them, the
  change between the first and last weekly averages, the latest of each tape
  measurement, and how many weeks have a complete photo set.

Weeks start on Monday; `week_start: "sunday"` moves them. Weights come back in
the unit of the most recent weigh-in, and tape measurements in the unit of the
most recent one, unless `weight_unit` or `length_unit` says otherwise. A
converted reading carries what was recorded beside it. A day or a week with no
weigh-in has `null`, never an estimate.

A reading must be under a plausible ceiling for its unit (700 kg, 1,500 lb,
300 cm, 120 in), so a slipped digit is refused rather than averaged. An id is
one record's: a photo cannot reuse a measurement's id, or the other way round.

Fixing a reading is `update_body_entry {id, …}` with the new values: a changed
`unit` does not convert the value, so pass the value as it reads in the new
unit. `deleted: true` deletes, `false` undoes.

### The scale

The scale is a **Yunmai**, and its weigh-ins arrive by themselves. The YUNMAI
app syncs each one to Yunmai's cloud; strad's [Yunmai server](/servers/yunmai/)
signs in to it the way the app does and reads them back; and this server files
the scale's readings into the Measurements tab beside the hand-entered rows.
`get_body`'s daily weight, weekly average and week-over-week change read them
like any other weigh-in. Nothing is set up on a phone.

```mermaid
flowchart LR
  scale[Yunmai scale] -- Bluetooth --> app[YUNMAI app]
  app --> cloud[Yunmai cloud]
  dt[diet-tracker] -- "get_body / sync_scale" --> core[strad core /_strad/reach]
  core -- list_weigh_ins --> ym[yunmai]
  ym -- "sign-in + scale/list.json" --> cloud
  dt -- append --> sheet[(Measurements tab)]
```

**On read.** `get_body` syncs the range it was asked for (up to today) before
it answers, so a check-in always sees the morning's weigh-in. There is no
schedule: strad runs none, and a timer in every bundle instance would poll
Yunmai whether or not anyone reads. A range synced in the last five minutes is
not asked for again (`scale_sync.status: "current"`). A failed sync never fails
`get_body`: it answers from the sheet and says why under `scale_sync`, and the
failure is reported rather than retried on read for five minutes, so a wrong
password is not a sign-in attempt on every read. The scale gets eight seconds;
past that, `get_body` answers without it. Two reads at once share one sync.
`sync_scale {from?, to?}` does the same on request, the last 14 days by default.

**Only what the scale produced.** The sync asks for every reading and decides
itself: a `manual` reading (typed into the YUNMAI app) or an `unknown` one is never
filed, and each is counted under `not_from_scale` and listed under `skipped`
with why. Which is which is the [Yunmai server's](/servers/yunmai/) call, made
on the device a reading names. Weight comes from every reading taken on the scale; body
fat only from one with an impedance reading. Every reading goes through the
same path as `import_scale_readings` below, under `source` `yunmai`: keyed
`yunmai:<metric>:<instant>`, so a sync re-run any number of times files each
reading once, a reading deleted with `update_body_entry` (a weigh-in after
breakfast, say) stays deleted, and the same reading sent by both paths is one
row. With a scale configured, `get_body` is listed with `readOnlyHint: false`,
because it files those readings.

**The grant.** A fourth flow-through grant, onto the scale's one read, and
`DIET_TRACKER_SCALE_SLUG` naming the slug:

```yaml
- slug: diet-tracker
  env:
    DIET_TRACKER_SCALE_SLUG: yunmai
  reaches:
    - slug: yunmai
      tools: [list_weigh_ins]

- slug: yunmai
  # …its usual fields…
  reachableFrom: [diet-tracker]
```

`DIET_TRACKER_TZ` and the scale's `YUNMAI_TZ` should be the same zone: the
range is days on the diary's clock, and the scale reads them on its own.

Like the others, the grant is held by the whole `bundle` component
([limitations](/limitations/) #177): every mount on it could read the scale's
weigh-ins.

### A device feed

`import_scale_readings` files a scale's readings that something else sends:
originally an iOS Shortcut posting Apple Health samples, before the Yunmai sync
existed. The sync reuses it, and it stays for any scale that has no cloud to
read.

**The tool.** `import_scale_readings {source, readings}` takes each reading as
`{taken_at, metric, value, unit}`:

```json
{
  "source": "yunmai",
  "readings": [
    { "taken_at": "2026-12-06T07:05:11-08:00", "metric": "weight", "value": 181.4, "unit": "lb" },
    { "taken_at": "2026-12-06T07:05:11-08:00", "metric": "body_fat", "value": 21.3, "unit": "%" }
  ]
}
```

- `taken_at` is the sample's ISO 8601 date-time **with its offset**, and the
  reading is filed under the date and time at that offset. The Shortcut formats
  a sample at the phone's offset when it sends it, which is the weigh-in's own
  in all but one case: a reading first sent after the phone changed time zones
  is filed at the new zone's clock. A timestamp with no offset is refused: its
  instant would be a guess.
- `metric` is `weight` (kg or lb, stored as given) or `body_fat` (percent).
  Tape measurements come from a tape and stay with `log_measurements`.
- A reading's id is `source:metric:instant`, e.g.
  `yunmai:weight:20261206T150511Z`. The Shortcut re-sends the last fourteen
  days every morning and each reading is still one row. A reading deleted with
  `update_body_entry` (a weigh-in after breakfast, say) stays deleted, because
  its id still exists.
- `source` is stored on every row, so an imported reading is `yunmai` and a
  typed one `manual`. An import may not claim `manual`, `app`, `mcp` or
  `scale`, the sources typed readings carry.
- Two readings at the same instant (to the second) in one call are one: the
  first is kept and the second is listed under `rejected`, so a sample with a
  different value is never dropped silently.
- A phone's spellings are forgiven, and nothing else: a unit in any case or
  with an `s` (`LBS`, `Kg`), and a value sent as a plain decimal string
  (`"181.4"`, or `"181,4"` in a comma locale).
- A reading that cannot be filed honestly is listed under `rejected` with its
  reason, and the others still land: no offset, body fat sent as a fraction
  (`0.213`, which would be a 0.2% body fat), a time in the future, a number over
  the plausibility ceiling, a tape metric. An automatic feed that failed the
  whole batch on one bad sample would block every later morning behind it. Over
  200 readings fails the whole call, so keep the window at 14 days.
- Any weight above zero is a weigh-in: there is no floor, so a pet or a bag on
  the scale is filed if the Yunmai app files it. Delete it with
  `update_body_entry` and it stays deleted.

Nothing is converted, rounded or invented. The tool cannot tell a scale's
sample from a typed one, so the Shortcut filters by the Health **source**, and
only the Yunmai app's samples are sent.

**The slug.** The Shortcut's token is the most exposed credential that reaches
the diary: it lives on a phone. So it is not entitled to `diet-tracker`. It
holds the `scale-import` role, entitled to one slug, `diet-tracker-import`: the
same mount, with `tools: allow: [import_scale_readings]`. That token can append
scale readings and do nothing else. It cannot read the diary, edit it or delete
from it. Both slugs are one process and one store, so an import lands in the
diary `diet-tracker` reads.

```yaml
roles:
  scale-import:
    servers: [diet-tracker-import]

servers:
  - slug: diet-tracker-import
    kind: supplementary-image
    image: ghcr.io/tadasant/strad-bundle:latest
    bundle: bundle
    path: /diet-tracker
    entitlements: [admin, scale-import]
    tools:
      allow: [import_scale_readings]
```

Mint the token at the console's [`/tokens`](/auth/overview/#managing-tokens-the-tokens-console)
with the `scale-import` role and paste it into the Shortcut. Revoking it there
stops the import and touches nothing else.

**The Shortcut.** One call to `/mcp`, no MCP client: strad's `/mcp` is
stateless, so a single JSON-RPC `tools/call` POST is a complete request.

1. **Find Health Samples** where Type is *Weight*, Start Date is in the last 14
   days, and Source is *YUNMAI*. For each sample (**Repeat with Each**):
   **Format Date** its Start Date as ISO 8601 with the time, then add a
   **Dictionary** `{taken_at: <formatted date>, metric: "weight", value:
   <Value>, unit: <Unit>}` to a `readings` variable. Set the `value` field's
   type to **Number**. A Text field still works (the tool reads a decimal
   string), but Number is what the tool expects.
2. The same for *Body Fat Percentage*, with `metric: "body_fat"` and
   `unit: "%"`.
3. **Get Contents of URL**: `POST https://<strad host>/mcp?servers=diet-tracker-import`
   with headers `Authorization: Bearer <token>`, `Content-Type: application/json`
   and `Accept: application/json, text/event-stream`, and a JSON body. Set `id`
   as a **Number** field, `params` and `arguments` as **Dictionary**, and
   `readings` as an **Array** holding the variable:

   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "tools/call",
     "params": {
       "name": "diet-tracker-import__import_scale_readings",
       "arguments": { "source": "yunmai", "readings": "<the readings variable>" }
     }
   }
   ```

Run it from two personal automations, both set to run without asking: **App →
YUNMAI → Is Closed**, which fires right after the morning weigh-in has synced,
and a **Time of Day** backstop later in the morning. Health data cannot be read
while the phone is locked, so a run on a locked phone does nothing, and the next
one catches up: the window is fourteen days and re-sending is free.

The answer comes back as a server-sent event, `event: message` and a `data:`
line holding the JSON-RPC result, which Shortcuts treats as text. **Quick Look**
on it shows what landed: `imported`, `already_imported`, and `rejected` with
each reason. Run it by hand once after building it. If body fat comes back
rejected as a fraction, add a **Calculate** ×100 to step 2.

## The app


`get_day` carries `_meta.ui.resourceUri: ui://diet-tracker/app`, and the server
serves that resource: one self-contained HTML document
(`servers/diet-tracker/shared/ui/app.html`, with `ui/pure.js` inlined). The
console renders it at `/apps/diet-tracker`, behind its Google sign-in, in a
sandboxed frame with no network ([Apps in the console](/servers/apps/)). On an
iPhone, open that page in Safari and add it to the home screen. It is built for
a 390 px wide phone first.

The page loads nothing from the network, keeps no `localStorage` (its frame has
an opaque origin), and writes every string from the diary with `textContent`.
Every read and write is a `tools/call` to this server's own tools, so the app
can do nothing the tools cannot.

### Screens

- **Today.** Four bars are the headline: protein, carbs and fat against the
  goal, with what is left, and alcohol as a ceiling that turns amber once over.
  kcal is one derived number above them. Below are the four slots. The slot for
  the time of day is open (breakfast before 10:30, lunch to 15:00, dinner
  17:00–21:30, snack otherwise), and on another day, every slot with entries.
  An open slot has a **Repeat** chip (that slot from the most recent day in the
  last week) and up to six **usuals**, from `get_day`'s suggestions, and a
  **+ Add** chip. `‹ ›`, a swipe, or the arrow keys change the day.
- **Add sheet.** Opens with the search field focused. Chips: **Recent** (what
  has been logged before), **Recipes**, **Drinks**, **Restaurant**, **Quick add**. The library
  comes once with `get_day`'s `include_library` and is filtered on the phone, in
  the server's frecency order. Tapping a row logs it at its last amount and keeps
  the sheet open ("Added 2 · Done"). Tapping its amount pill opens a stepper
  first. Drinks has the three standard drinks — beer 12 oz 5% (14.0 g alcohol,
  13 g carbs), wine 5 oz 13% (15.2 g, 4 g), spirit 1.5 oz 40% (14.0 g, 0 g) —
  saved to the library under fixed ids the first time, so they become usuals like
  any food, and a custom drink from volume, ABV and carbs. **Restaurant** takes
  a restaurant, an item and an optional size word, shows the expected protein,
  carbs, fat and kcal with their range and where they came from, and **Add 1
  item** saves it as a restaurant food and logs it. The food is named from the
  menu when MenuStat matched ("McDonald's — Big Mac" for "mcd big mac") and
  keeps the menu item's id, so estimating it again updates one food. Saved
  restaurant items are listed below. Quick add takes the four grams;
  given a name, it is saved as a food first. The last row is **Search the
  nutrition database**.
- **Database sheet.** The query carries over from the Add sheet. Results show a
  USDA or MenuStat badge and their macros. Tapping one loads its portions:
  chips for each portion and for grams, a stepper, and **Add**, which saves the
  food to the library under the source's own id (`usda:169756`), at the chosen
  portion, and logs it. From then on it is a library food, so the next time it
  is a usual: one tap. **More results from FatSecret** shows FatSecret's matches
  as read-only rows with the attribution link, and no button that logs them.
- **Edit sheet.** Tap an entry: a stepper (a quarter serving, or 10 g or ml), a
  switch between servings and weight when the weight is known, the slot, the
  date, and Delete. Stepper presses are drawn at once and written as one
  `update_entry` after a short pause or when the sheet closes.
- **Library.** The goal, then **Recipes**, foods and drinks, and "Reload from
  sheet". **Goal** shows the four grams; Edit, then Save, sets the goal from
  today with `set_goal`. **Sync from journal** calls `sync_recipes` until
  nothing remains and says what changed. A recipe row is badged `partial` or
  "check servings".
- **Recipe sheet** (`#library/recipe/<id>`). Per-serving macros, the unresolved
  count, a servings stepper with **Confirm** (or **Save**), and every ingredient
  line with what it matched, its grams and macros. Tapping a line opens its fix:
  grams, **Re-match…** (a USDA search on the line's food), **Leave it out**,
  **Clear my fix**. Each is one `save_recipe`. **Open the Cooking Journal** opens
  the page.
- **Body** (`#body`). One `get_body` call for the last eight Monday-start weeks.
  **Weigh-in** takes a number, kg or lb (starting on the unit last used), and
  **Save weight** records it with the device's time; the line under it says
  today's weight and how many weigh-ins it averages. **This week** shows the
  week's average, its change, and which progress photos it has. **Weekly
  averages** lists eight weeks with days weighed, photos and that week's tape
measurements. Below
  are a **Measurements** form (the seven tape measurements and body fat), a
  **Progress photo** form that takes a pose and a pasted link, and the last
  seven days' records with **Delete**. A save keeps its client id until it
  lands, so tapping Save again after a failure never records it twice; editing
  the number, unit or link first makes it a new reading.
- **Progress** (`#progress`, `#progress/14`, `#progress/90`, `#progress/all`).
  Three charts on one date axis, for 2 weeks, 1 month (the default), 3 months
  or all. **Weight**: a dot per day weighed (the day's mean, as `get_body`
  gives it) and the trailing **7-day average**, the mean of the daily weights
  of that day and the six before it. A day with no weigh-in of its own still
  has an average while its week has one, so the line runs through a skipped
  morning and breaks only after a whole week with none; the first day's
  average has its week behind it because the body read starts six days
  early. Above it, the latest average and its change over the range.
  **kcal per day** and **Protein per day**: a bar per logged day against the
  goal in force that day, a dashed line that breaks where there was none, with
  the average and how many days with a goal were within 10% of it (the rule
  `get_log` uses for a macro, applied to kcal too). A day with nothing logged
  is a gap, never a zero. Hovering, or touching and dragging on a phone, puts
  a crosshair on a day and reads it out: the weigh-in and the average, or the
  intake, the goal and the difference. Each range is two reads, ONE `get_log`
  and ONE `get_body`, cached apart: a diary or goal write drops only the
  `get_log` read, a body write only the `get_body` one. **All** reaches back as far as
  one call does, 366 days, and starts at the first day with anything logged or
  weighed. There is no weight goal: the server keeps none, so the weight chart
  has no goal line. The charts are inline SVG drawn from `ui/pure.js`'s
  `progressData` and `progressChart`, at the width they are shown at.
  `https://<strad host>/apps/diet-tracker#progress/30` is a link a message can
  carry: the console hands the hash to the app ([Apps in the console](/servers/apps/)),
  behind the console's sign-in like the rest of the app.
- **Trends** (`#trends`, `#trends/28`, `#trends/90`). A 7, 28 or 90-day toggle,
  each ONE `get_log` call for the days ending today, kept until a write lands.
  A line says how many days were logged and the streak, which can run back
  past the range. Four rows, in the Today screen's bars, put each macro's
  average against the average goal over the same days, the days with a goal
  in force, with "5 of 7 days within goal" (alcohol: "at or under"). Below
  is one stacked bar per day, kcal by macro, with the goal as a dashed line that
  breaks where no goal was in force. An unlogged day is a gap, a faint tick at
  the baseline, and is in no average. Tapping a day opens it. The chart is
  inline SVG drawn from `ui/pure.js`'s `trendChart`; there is no chart library.
  Today is in the range as it stands, so a day in progress pulls the averages
  down until it is logged.

Taps on the common paths: glancing at today, 0; re-logging a usual, 1;
repeating yesterday's meal, 1; re-logging at a different amount, 3 (the chip,
the entry, the stepper); a standard drink, 3 (+ Add, Drinks, Beer); a new food
from the database, 4 and typing (+ Add, Search the nutrition database, the
result, Add); a restaurant item, 4 and typing (+ Add, Restaurant, Estimate,
Add); the goal, Library → Goal → Edit → Save.

### Writes

Every write is optimistic: it is drawn before the server answers. Writes go out
one at a time, in order, so an undo never overtakes what it undoes.

- A log carries **client-generated ids** for its items, and `log_entries` is
  idempotent on them, so sending it again never logs twice — including when the
  first attempt landed and only its answer was lost. Repeat logs its items with
  new ids rather than `copy_from`, which is not idempotent.
- An edit sends **absolute values** — an amount, a slot, `deleted: true` — so
  sending it twice lands in the same place.
- Each write shows a 5-second toast with **Undo**. Undo is itself a write: a
  delete for a log, the reverse values for an edit.
- A write that fails leaves its entry on screen as the server last had it, with
  a red **retry** chip, and a banner counts every failed write on any day with
  **Retry all**. Retry sends the same call again. Later writes to the same entry
  wait behind a failed one, so a retry never lands after, and undoes, a newer
  change; writes to other entries carry on. The Edit sheet's **discard** gives up
  on an entry's failed writes, for one that will never succeed.
- Two appends of one client id fold to one entry (the highest `rev` per id wins,
  and equal revs fold to one), so even a retry racing a slow first attempt costs
  a spare sheet row, not a second entry.

Once a write lands, the page reads the day again. It keeps drawing the write on
top until a read that started after it landed has come back.

The page uses the device's own date and clock, and sends the date with every
call. `DIET_TRACKER_TZ` decides "today" only for a call that gives no date.

### The dev harness

`servers/diet-tracker/dev/harness.mjs` hosts the page the way the console does —
the same sandbox and CSP, the same bridge and `x-strad/` extensions — over the
real server on a memory store seeded with a week of diary. It can fail the next
write before it reaches the server, or after it lands, to show the retry and that
a retry does not duplicate. `cd servers/diet-tracker && npm run build && node
dev/harness.mjs`, then open `http://127.0.0.1:8795/` at a 390 px viewport.

## Storage

Two stores behind one interface, picked by `DIET_TRACKER_STORE`:

- **`sheet`** (the default) — the Google Sheet.
- **`memory`** — process memory. A restart or a deploy empties it, and every tool
  result says `durable: false`. Staging runs this, because staging has no
  `google-sheets` slug to reach.

### The sheet

Eight tabs. The server creates any that are missing, writes a missing header, and
adds a missing column at the right-hand end of a header. It never moves or
renames a column, and it finds every column by its header text, so a person can
reorder them: every append re-reads the header row first and writes in the
order the sheet has then.

| Tab                 | Holds                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `Entries`           | the diary, as an append-only log: `id`, `rev`, date, slot, what was logged, a macro snapshot  |
| `Foods`             | the library: per-serving macros, serving label and size, source, `archived`                     |
| `Recipes`           | a row per change to a recipe: per-serving and total macros, servings, status, the content hash  |
| `RecipeIngredients` | a recipe's lines, a whole new set per compute, with matches, grams, flags and overrides          |
| `Goals`             | dated goals: `effective_from` and the four grams                                                |
| `Measurements`      | the body log, as an append-only log: `id`, `rev`, date, time, metric, value, unit, source       |
| `Photos`            | progress photos, as an append-only log: `id`, `rev`, date, pose, and the link — never the image |
| `Meta`              | `schema_version`                                                                                |

**The fold.** In `Entries`, an id's highest `rev` wins. A delete is a row with
`deleted` true at a higher rev, and an undo is a row above that. Two rows with
the same id and rev — a retried append — fold to one, the later `written_at`.
In `Foods` and `Recipes` the latest `updated_at` for an id wins, a recipe's
ingredients are the `RecipeIngredients` rows of its latest `computed_at`, and in
`Goals` the latest
`set_at` for an `effective_from`. `Measurements` and `Photos` fold like
`Entries`. Ties go by timestamp rather than row order
because row order is not reliable: Sheets appends after the table it finds
under the header, and a row a person has cleared ends that table, so a later
append can land above older rows. An entry's macros are a snapshot taken when
it was logged, so editing a food never changes the past.

**Reads are bounded.** The folded state is cached in process memory. A call
reads only the rows below the last one it has seen of the three logs —
`Entries`, `Measurements` and `Photos`. The whole sheet is read again on a cold
start, every 15 minutes, or when `get_day` or `get_body` is called with
`reload: true`. A hand edit to a row already read shows up at the next full
read; a row appended to one of the three logs shows up on the next call, and one
appended to the library, recipes or goals at the next full read.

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
| `DIET_TRACKER_NUTRITION_SLUG` | `nutrition-facts`                 | the slug the food-database grant reaches                                                           |
| `DIET_TRACKER_NOTION_SLUG`    | `notion-t3s-marketing`            | the Notion slug the journal grant reaches                                                          |
| `DIET_TRACKER_JOURNAL_PAGE_ID` | —                                | the Cooking Journal's bare page id; the grant pins `notion-fetch`'s `id` to exactly this string    |
| `DIET_TRACKER_SCALE_SLUG`     | —                                 | the smart-scale slug the body log syncs from (`yunmai`); unset, there is no scale                 |

`STRAD_CORE_URL` and `STRAD_INTERNAL_TOKEN` are not configured by hand: core
puts both on every bundle container, and the bundle host passes them through to
this mount. With the sheet store and any of the three missing, the mount is
degraded, its tools still list, and every call names the missing variable. The
memory store needs neither for the diary; the database and recipe tools still
do. Without `DIET_TRACKER_JOURNAL_PAGE_ID`, `sync_recipes` names it and the
rest works, recipes by hand included.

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
    - slug: nutrition-facts
      tools: [search_foods, get_food, estimate_components, estimate_restaurant_item]
    - slug: notion-you
      tools: [notion-fetch]
      pin: { id: "<journal page id>" }

- slug: google-sheets-you-rw
  # …its usual fields…
  reachableFrom: [diet-tracker]

- slug: nutrition-facts
  # …its usual fields…
  reachableFrom: [diet-tracker]

- slug: notion-you
  # …its usual fields…
  reachableFrom: [diet-tracker]
```

with `DIET_TRACKER_NOTION_SLUG: notion-you` and `DIET_TRACKER_JOURNAL_PAGE_ID`
set to the same page id the pin names.

Staging has the `nutrition-facts` grant and no sheet: a real food database over
a memory diary. It has no Notion slug, so its recipes are by hand only.

`update_sheet_values` writes header rows only, and `add_sheet` creates the
eight tabs on first use, and the two body tabs on a sheet that predates them. Both are in the grant because the server sets up its own
sheet.

The reads use `get_sheet_values` with `format: "json"`.
`batch_get_sheet_values` would be one call instead of eight, but it returns a
markdown table that it may truncate, which cannot be parsed back into cells
safely.

## Limits

See [limitations](/limitations/) #177:

- the grant is held by the whole `bundle` component, which hosts third-party
  code;
- staging's diary is in memory and is not durable;
- the sheet path has met only a fake of core's reach endpoint;
- the food-database grant is held by the whole `bundle` too, and spends
  FatSecret's shared daily budget: a search only when FatSecret is asked for,
  an estimate always, since nutrition-facts' estimate tools cannot leave it out;
- the journal parser has met only a representative fixture of `notion-fetch`'s
  output, not the real Cooking Journal; the first real sync is its test, and a
  line it reads wrong gives a wrong amount, so check a recipe's lines once;
- every recipe compute spends FatSecret's shared daily budget, for answers it
  discards;
- the Notion grant is held by the whole `bundle` as well, read-only on one
  pinned page;
- the app has met only the dev harness, not the console;
- the body log is health data on the same sheet, under the same grant; a photo
  is a link the server never opens, so a broken one still counts;
- the Yunmai sync signs in to an API Yunmai does not publish, and has met one
  real account and one scale (see [limitations](/limitations/) #189);
- the device-feed path has no feed: nothing sends it Apple Health samples
  ([limitations](/limitations/) #186).
