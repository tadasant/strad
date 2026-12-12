/*
 * The diet-tracker app's PURE pieces — no DOM, no bridge, no clock, no
 * randomness of their own. `src/resources.ts` inlines this file into app.html
 * at its PURE placeholder, so the served page stays one self-contained
 * document; the unit tests (test/pure.test.ts) load the same file the same
 * way. Nothing here may touch `document`, `window`, storage or the network.
 *
 * The page keeps two things: the SERVER's view of each day it has loaded (a
 * `get_day` result), and a list of WRITES (ops) it has made since. What is
 * drawn is always `dayModel(serverDay, ops)`: the server's day with every op
 * that touches it applied on top. That is what makes every write optimistic,
 * and what lets a failed write stay on screen with a retry chip until it lands.
 */
const DietPure = (() => {
  "use strict";

  const SLOTS = ["breakfast", "lunch", "dinner", "snack"];
  const SLOT_LABEL = { breakfast: "Breakfast", lunch: "Lunch", dinner: "Dinner", snack: "Snack" };
  const MACROS = ["protein_g", "carbs_g", "fat_g", "alcohol_g"];
  const MACRO_LABEL = { protein_g: "Protein", carbs_g: "Carbs", fat_g: "Fat", alcohol_g: "Alcohol" };
  const MACRO_SHORT = { protein_g: "P", carbs_g: "C", fat_g: "F", alcohol_g: "A" };

  const round1 = (n) => Math.round(n * 10) / 10;
  /** Amounts step in quarters of a serving, so they keep two decimals. */
  const round2 = (n) => Math.round(n * 100) / 100;
  /** kcal is derived, never an input: 4 P + 4 C + 9 F + 7 A. The server's rule (`model.ts` kcalOf). */
  const kcalOf = (m) => Math.round(4 * m.protein_g + 4 * m.carbs_g + 9 * m.fat_g + 7 * (m.alcohol_g || 0));
  const zero = () => ({ protein_g: 0, carbs_g: 0, fat_g: 0, alcohol_g: 0 });
  const pick = (m) => ({ protein_g: +m.protein_g || 0, carbs_g: +m.carbs_g || 0, fat_g: +m.fat_g || 0, alcohol_g: +m.alcohol_g || 0 });
  const add = (a, b) => ({
    protein_g: a.protein_g + b.protein_g,
    carbs_g: a.carbs_g + b.carbs_g,
    fat_g: a.fat_g + b.fat_g,
    alcohol_g: a.alcohol_g + b.alcohol_g,
  });
  const scale = (m, f) => ({
    protein_g: round1(m.protein_g * f),
    carbs_g: round1(m.carbs_g * f),
    fat_g: round1(m.fat_g * f),
    alcohol_g: round1(m.alcohol_g * f),
  });
  const withKcal = (m) => {
    const r = { protein_g: round1(m.protein_g), carbs_g: round1(m.carbs_g), fat_g: round1(m.fat_g), alcohol_g: round1(m.alcohol_g) };
    return { ...r, kcal: kcalOf(r) };
  };
  const totalsOf = (entries) => withKcal(entries.reduce((acc, e) => add(acc, pick(e)), zero()));

  // ── Dates ─────────────────────────────────────────────────────────────
  const DATE = /^\d{4}-\d{2}-\d{2}$/;
  function isDate(s) {
    if (typeof s !== "string" || !DATE.test(s)) return false;
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }
  function addDays(date, n) {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  /** The DEVICE's local calendar date and minutes past midnight. The page passes `new Date()`. */
  function localNow(now) {
    const p = (n) => String(n).padStart(2, "0");
    return {
      date: `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`,
      minutes: now.getHours() * 60 + now.getMinutes(),
    };
  }
  /** The server's rule (`model.ts` slotAt): breakfast before 10:30, lunch to 15:00, dinner 17:00–21:30, snack otherwise. */
  function slotAt(minutes) {
    if (minutes < 10 * 60 + 30) return "breakfast";
    if (minutes < 15 * 60) return "lunch";
    if (minutes >= 17 * 60 && minutes < 21 * 60 + 30) return "dinner";
    return "snack";
  }
  const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  /** "Mon Nov 30" — with "Today" / "Yesterday" / "Tomorrow" in front when it is one. */
  function dayTitle(date, today) {
    const d = new Date(`${date}T00:00:00Z`);
    const base = `${WEEKDAY[d.getUTCDay()]} ${MONTH[d.getUTCMonth()]} ${d.getUTCDate()}`;
    const rel = relativeDay(date, today);
    return rel ? `${rel} · ${base}` : base;
  }
  function relativeDay(date, today) {
    if (date === today) return "Today";
    if (date === addDays(today, -1)) return "Yesterday";
    if (date === addDays(today, 1)) return "Tomorrow";
    return "";
  }
  /** "Yesterday's lunch", "Sat's lunch" — the label on a Repeat chip. */
  function repeatLabel(fromDate, onDate, slot) {
    const name = SLOT_LABEL[slot].toLowerCase();
    if (fromDate === addDays(onDate, -1)) return `Yesterday's ${name}`;
    const d = new Date(`${fromDate}T00:00:00Z`);
    return `${WEEKDAY[d.getUTCDay()]}'s ${name}`;
  }

  // ── Routes ────────────────────────────────────────────────────────────
  // The hash is the whole route, so a refresh or Back lands where it was:
  //   ""                       today
  //   day/2026-11-29           another day
  //   …/add/lunch              the Add sheet over a day, for a slot
  //   …/entry/<id>             the Edit sheet for an entry
  //   …/db/lunch               the database search, over a day, for a slot
  //   library · library/goal   the Library tab, and its goal editor
  //   library/recipe/<id>      a recipe
  //   trends · trends/28       the Trends tab, over 7 (the default), 28 or 90 days
  //   progress · progress/90   the Progress tab, over 14, 30 (the default), 90 days or all
  // A route is `{tab, date, sheet}`; `date` is null for "today".
  const ID = /^[A-Za-z0-9_.:-]{1,64}$/;
  function parseRoute(hash) {
    const h = String(hash || "").replace(/^#/, "");
    let parts;
    try { parts = h.split("/").map(decodeURIComponent); } catch (e) { parts = []; }
    if (parts[0] === "library") {
      if (parts[1] === "goal") return { tab: "library", date: null, sheet: { type: "goal" } };
      if (parts[1] === "recipe" && ID.test(parts[2] || "")) return { tab: "library", date: null, sheet: { type: "recipe", id: parts[2] } };
      return { tab: "library", date: null, sheet: null };
    }
    if (parts[0] === "body") return { tab: "body", date: null, sheet: null };
    if (parts[0] === "progress") {
      const r = parts[1] === "all" ? "all" : Number(parts[1]);
      return { tab: "progress", date: null, sheet: null, range: PROGRESS_RANGES.includes(r) ? r : PROGRESS_DEFAULT };
    }
    if (parts[0] === "trends") {
      const n = Number(parts[1]);
      return { tab: "trends", date: null, sheet: null, range: TREND_RANGES.includes(n) ? n : 7 };
    }
    let date = null;
    let rest = parts;
    if (parts[0] === "day" && isDate(parts[1])) {
      date = parts[1];
      rest = parts.slice(2);
    }
    let sheet = null;
    if (rest[0] === "add") sheet = { type: "add", slot: SLOTS.includes(rest[1]) ? rest[1] : null };
    else if (rest[0] === "entry" && ID.test(rest[1] || "")) sheet = { type: "entry", id: rest[1] };
    else if (rest[0] === "db") sheet = { type: "db", slot: SLOTS.includes(rest[1]) ? rest[1] : null };
    return { tab: "today", date, sheet };
  }
  function buildRoute(route) {
    if (route.tab === "library") {
      if (route.sheet && route.sheet.type === "goal") return "library/goal";
      if (route.sheet && route.sheet.type === "recipe") return `library/recipe/${encodeURIComponent(route.sheet.id)}`;
      return "library";
    }
    if (route.tab === "body") return "body";
    if (route.tab === "progress") return route.range && route.range !== PROGRESS_DEFAULT && PROGRESS_RANGES.includes(route.range) ? `progress/${route.range}` : "progress";
    if (route.tab === "trends") return route.range && route.range !== 7 ? `trends/${route.range}` : "trends";
    const parts = route.date ? ["day", route.date] : [];
    const s = route.sheet;
    if (s && (s.type === "add" || s.type === "db")) parts.push(s.type, ...(s.slot ? [s.slot] : []));
    else if (s && s.type === "entry") parts.push("entry", encodeURIComponent(s.id));
    return parts.join("/");
  }

  // ── Amounts ───────────────────────────────────────────────────────────
  /** "1 serving", "1.5 servings", "170 g", "355 ml". */
  function amountLabel(amount, unit) {
    const n = unit === "serving" ? round2(amount) : round1(amount);
    if (unit === "g") return `${n} g`;
    if (unit === "ml") return `${n} ml`;
    return `${n} serving${n === 1 ? "" : "s"}`;
  }
  /** A chip's short amount: "1", "170 g". */
  function shortAmount(amount, unit) {
    return unit === "serving" ? String(round2(amount)) : amountLabel(amount, unit);
  }
  /** One stepper press: ±0.25 of a serving, ±10 g or ml. Never below one step. */
  function stepAmount(amount, unit, dir) {
    const step = unit === "serving" ? 0.25 : 10;
    const next = Math.round((amount + dir * step) / step) * step;
    return Math.max(step, round2(next));
  }
  function macroLine(m) {
    const parts = [`${Math.round(m.protein_g)}P`, `${Math.round(m.carbs_g)}C`, `${Math.round(m.fat_g)}F`];
    if (m.alcohol_g > 0) parts.push(`${Math.round(m.alcohol_g)}A`);
    return parts.join(" ");
  }

  /**
   * Macros for `amount` `unit` of a library item — the server's `scaleItem`,
   * so the optimistic entry matches what the server will write. Null when the
   * item cannot be logged that way (grams for an item with no serving size).
   */
  function scaleItem(item, amount, unit) {
    if (!(amount > 0)) return null;
    const per = pick(item.per_serving);
    if (unit === "serving") {
      return { macros: scale(per, amount), grams: item.serving_grams ? round1(item.serving_grams * amount) : null };
    }
    if (!item.serving_grams) return null;
    return { macros: scale(per, amount / item.serving_grams), grams: round1(amount) };
  }

  /**
   * An entry at a new amount and unit — the server's `update_entry` rule:
   * same unit scales by the ratio; across units the entry's weight is the
   * bridge. Null when it cannot convert.
   */
  function rescaleEntry(entry, amount, unit, foodServingGrams) {
    if (!(amount > 0)) return null;
    let factor;
    let grams;
    if (unit === entry.unit) {
      factor = amount / entry.amount;
      grams = entry.grams === null || entry.grams === undefined ? null : round1(entry.grams * factor);
    } else {
      if (entry.kind === "quick") return null;
      const perServing = entry.unit === "serving" && entry.grams ? entry.grams / entry.amount : foodServingGrams || null;
      const current = entry.grams || (entry.unit === "serving" && foodServingGrams ? entry.amount * foodServingGrams : null);
      if (!current || (unit === "serving" && !perServing)) return null;
      grams = round1(unit === "serving" ? amount * perServing : amount);
      factor = grams / current;
    }
    return { ...entry, ...scale(pick(entry), factor), amount, unit, grams };
  }
  /** The weight unit an entry can switch to: g for food, ml for a drink, or null. */
  function weightUnit(entry, foodServingGrams) {
    if (entry.kind === "quick" || entry.kind === "recipe") return null;
    const knows = entry.grams || foodServingGrams;
    if (!knows) return null;
    return entry.kind === "drink" ? "ml" : "g";
  }

  // ── Drinks ────────────────────────────────────────────────────────────
  /** Grams of ethanol: ml × ABV × 0.789 (ethanol's density). */
  const alcoholGrams = (ml, abvPercent) => round1(ml * (abvPercent / 100) * 0.789);
  /**
   * The three standard drinks, as library foods with FIXED ids, so logging one
   * twice is one food, and it becomes a usual like anything else.
   * Beer 12 oz 5% → 14.0 g, wine 5 oz 13% → 15.2 g, spirit 1.5 oz 40% → 14.0 g.
   */
  const DRINK_PRESETS = [
    { id: "drink_beer", name: "Beer", serving_label: "12 oz (355 ml), 5%", ml: 355, abv: 5, carbs_g: 13 },
    { id: "drink_wine", name: "Wine", serving_label: "5 oz (148 ml), 13%", ml: 148, abv: 13, carbs_g: 4 },
    { id: "drink_spirit", name: "Spirit", serving_label: "1.5 oz (44 ml), 40%", ml: 44.4, abv: 40, carbs_g: 0 },
  ];
  /** A drink as `save_food` arguments. */
  function drinkFood(d) {
    return {
      id: d.id,
      name: d.name,
      kind: "drink",
      serving_label: d.serving_label,
      serving_grams: d.ml,
      protein_g: 0,
      carbs_g: d.carbs_g,
      fat_g: 0,
      alcohol_g: alcoholGrams(d.ml, d.abv),
      source: "preset",
    };
  }
  /** A `save_food` argument set as the library item it becomes. */
  function foodAsItem(f) {
    return {
      id: f.id,
      kind: f.kind || "food",
      name: f.name,
      brand: f.brand || null,
      serving_label: f.serving_label || null,
      serving_grams: f.serving_grams || null,
      per_serving: withKcal(pick(f)),
      source: f.source || "manual",
    };
  }

  // ── The Add sheet's list ──────────────────────────────────────────────
  const CHIPS = ["recent", "recipes", "drinks", "restaurant", "quick"];
  const CHIP_LABEL = { recent: "Recent", recipes: "Recipes", drinks: "Drinks", restaurant: "Restaurant", quick: "Quick add" };
  /**
   * The library filtered locally: every word of the query must match the name
   * or brand. `library` arrives from the server already in frecency order,
   * which is kept. `recent` keeps only what has been logged before (when
   * nothing is typed); `recipes`, `drinks` and `restaurant` keep their kind.
   */
  function filterLibrary(library, query, chip) {
    const tokens = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    return library.filter((i) => {
      if (chip === "recipes" && i.kind !== "recipe") return false;
      if (chip === "drinks" && i.kind !== "drink") return false;
      if (chip === "restaurant" && i.kind !== "restaurant") return false;
      if (chip === "recent" && tokens.length === 0 && !i.last_used) return false;
      const hay = `${i.name} ${i.brand || ""}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  }
  /** What tapping a row logs: its last amount, else 1 serving. */
  function defaultAmount(item) {
    const u = item.last_used;
    if (u && u.amount > 0 && (u.unit !== "ml" || item.kind === "drink") && (u.unit === "serving" || item.serving_grams)) {
      return { amount: u.amount, unit: u.unit };
    }
    return { amount: 1, unit: "serving" };
  }

  // ── The food database (search_food_database, estimate_food) ───────────
  //
  // NOTHING FROM FATSECRET IS EVER LOGGED OR SAVED: its terms let its values
  // be kept for 24 hours at most. The server keeps FatSecret results in a
  // separate, unloggable block; these helpers refuse one anyway, so no button
  // the page draws can turn a FatSecret row into a write.
  const FATSECRET = { text: "Powered by fatsecret Platform API", url: "https://platform.fatsecret.com" };
  const namesFatSecret = (v) => typeof v === "string" && /fat\s*secret/i.test(v);
  const SOURCE_LABEL = { usda: "USDA", menustat: "MenuStat", fatsecret: "FatSecret" };
  /** "USDA · 2018", "MenuStat · Chipotle · 2018" — a hit's provenance line. */
  function sourceLine(hit) {
    return [SOURCE_LABEL[hit.source] || hit.source, hit.restaurant, hit.brand, hit.data_year].filter(Boolean).join(" · ");
  }
  /** The units the amount editor offers for a database food: each published portion, then grams when its weight is known. */
  function dbUnits(food) {
    const units = food.portions.map((p) => p.label);
    if (food.per_100g) units.push("g");
    return units;
  }
  /** Where the amount editor starts: one of the food's own default portion. */
  function dbStart(food) {
    const unit = food.default_portion || (food.per_100g ? "g" : food.portions[0] && food.portions[0].label);
    return { unit, amount: unit === "g" ? 100 : 1 };
  }
  /** `amount` of `unit` (a portion label, or "g") of a database food: its grams and macros, or null. */
  function dbScale(food, amount, unit) {
    if (!(amount > 0)) return null;
    if (unit === "g") {
      if (!food.per_100g) return null;
      return { grams: round1(amount), macros: withKcal(scale(pick(food.per_100g), amount / 100)) };
    }
    const p = food.portions.find((x) => x.label === unit);
    if (!p) return null;
    return { grams: p.grams ? round1(p.grams * amount) : null, macros: withKcal(scale(pick(p.macros), amount)) };
  }
  /** One step of the amount editor: a quarter of a portion, or 10 g. */
  const dbStep = (amount, unit, dir) => stepAmount(amount, unit === "g" ? "g" : "serving", dir);
  /** A restaurant item's library name: "Chipotle — Chicken Burrito". */
  function dbName(food) {
    return food.restaurant && !food.name.toLowerCase().includes(food.restaurant.toLowerCase()) ? `${food.restaurant} — ${food.name}` : food.name;
  }
  /**
   * What "Add" does for a database food: the `save_food` arguments (the food,
   * its serving the chosen portion — or its default portion when logging in
   * grams — under the source's own id, so picking it again updates one
   * food), and the amount and unit to log. Null for anything FatSecret.
   */
  function dbPlan(food, amount, unit) {
    if (!food || namesFatSecret(food.id) || namesFatSecret(food.source) || !(amount > 0)) return null;
    const servingLabel = unit === "g" ? food.default_portion || "100 g" : unit;
    const portion = food.portions.find((p) => p.label === servingLabel) || food.portions[0];
    if (!portion || (unit === "g" && !food.per_100g)) return null;
    const grams = portion.grams || null;
    const save = {
      id: food.id,
      name: dbName(food),
      ...(food.brand ? { brand: food.brand } : {}),
      kind: food.restaurant ? "restaurant" : "food",
      serving_label: grams && portion.label !== "100 g" && !/\d\s*g\b/.test(portion.label) ? `${portion.label} (${round1(grams)} g)` : portion.label,
      // Absolute, because picking a food again overwrites it: a portion with no
      // weight clears an older one's, and a pick brings an archived food back.
      serving_grams: grams,
      ...pick(portion.macros),
      source: food.id,
      archived: false,
    };
    if (unit === "g" && !grams) return null;
    return { save, amount: unit === "g" ? round1(amount) : round2(amount), unit: unit === "g" ? "g" : "serving" };
  }
  /** A slug of words for an id: "Chipotle", "chicken burrito" → "chipotle-chicken-burrito". */
  const slugOf = (...parts) => parts.filter(Boolean).join(" ").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  /**
   * What "Add" does for a restaurant estimate: a restaurant food at the
   * expected macros. Its id is STABLE — the menu item's own id when it came
   * from MenuStat, else one made from the restaurant, item and size — so
   * estimating it again updates one food rather than adding another. Its
   * name is the menu's when MenuStat matched ("McDonald's — Big Mac" for
   * "mcd big mac"), else what was typed.
   */
  function restaurantPlan(result) {
    const est = result && result.estimate;
    const from = est && est.expected_from;
    if (!est || !result.loggable || !from || namesFatSecret(from.id) || namesFatSecret(from.source)) return null;
    const input = result.input || {};
    const rest = String(input.restaurant || "").trim();
    const item = String(input.item || "").trim();
    // A size with a number in it names no menu item; nutrition-facts ignores it, and so does the label.
    const size = /\d/.test(String(input.size || "")) ? "" : String(input.size || "").trim();
    const title = (s) => s.replace(/(^|\s)\S/g, (c) => c.toUpperCase());
    const menu = from.source === "menustat" && from.restaurant;
    const id = menu ? from.id : `rest:${slugOf(rest, item, size)}`.slice(0, 64);
    return {
      save: {
        id,
        name: menu ? `${from.restaurant} — ${from.name}` : `${title(rest)} — ${title(item)}${size ? ` (${size})` : ""}`,
        kind: "restaurant",
        serving_label: size ? `1 ${size}` : "1 item",
        serving_grams: null,
        ...pick(est.expected),
        source: from.id,
        archived: false,
      },
      amount: 1,
      unit: "serving",
    };
  }
  /** "40–46" for a range; "" when it is one number, which says nothing a reader needs. */
  function rangeText(r) {
    if (!r) return "";
    const lo = Math.round(r.low), hi = Math.round(r.high);
    return lo === hi ? "" : `${lo}–${hi}`;
  }

  // ── Recipes ───────────────────────────────────────────────────────────
  const RECIPE_STATUS = { ok: "", partial: "partial", needs_review: "check servings" };
  /** A library recipe's status, from its `source` ("recipe:partial"). */
  const recipeStatus = (item) => String((item && item.source) || "").replace(/^recipe:?/, "");
  /** The badge a recipe row carries, or "" when it is fine. */
  function recipeBadge(status, unresolved) {
    if (status === "partial") return unresolved ? `${unresolved} unresolved` : "partial";
    return RECIPE_STATUS[status] || "";
  }
  /** An ingredient row's second line: what it matched, the grams, the macros. */
  function ingredientSub(i) {
    if (i.excluded) return "left out";
    const parts = [];
    if (i.matched_name) parts.push(i.matched_name);
    else if (i.flags.includes("to_taste")) parts.push("to taste");
    else if (i.flags.includes("overridden")) parts.push("your numbers");
    else if (i.flags.includes("unresolved")) parts.push("no match: counted as 0");
    if (i.grams) parts.push(`${round1(i.grams)} g`);
    if (!i.flags.includes("unresolved") && !i.flags.includes("to_taste")) parts.push(macroLine(i.macros));
    return parts.join(" · ");
  }
  /** One sync's result, in a line: "3 new, 1 changed · 2 to go". */
  function syncSummary(results) {
    const computed = results.flatMap((r) => r.computed || []);
    const fresh = computed.filter((c) => c.was === "new").length;
    const changed = computed.length - fresh;
    const last = results[results.length - 1] || {};
    const parts = [];
    if (fresh) parts.push(`${fresh} new`);
    if (changed) parts.push(`${changed} changed`);
    if (!parts.length) parts.push("no changes");
    if (last.remaining) parts.push(`${last.remaining} to go`);
    return parts.join(", ");
  }

  // ── Trends ────────────────────────────────────────────────────────────
  //
  // ONE get_log call per view: the last 7, 28 or 90 days ending today. The
  // server decides every number; these turn its answer into rows and chart
  // geometry. An unlogged day is a GAP: no bar, and in no average.
  const TREND_RANGES = [7, 28, 90];
  /** The get_log arguments for the last `n` days ending `today`. */
  const trendRange = (today, n) => ({ from: addDays(today, -(n - 1)), to: today });

  /**
   * One row per macro: intake against goal, LIKE FOR LIKE — both averaged
   * over the judged days (logged, with a goal in force) — and how many of
   * those days were within goal. With no goal in the range at all, the
   * average per logged day, against nothing.
   */
  function trendRows(summary) {
    const goal = summary.average_goal_per_judged_day;
    const avg = goal ? summary.average_per_judged_day : summary.average_per_logged_day;
    const judged = summary.days_judged_against_a_goal || 0;
    return MACROS.map((k) => {
      const a = avg ? round1(avg[k]) : null;
      const g = goal ? round1(goal[k]) : null;
      const ceiling = k === "alcohol_g";
      let pct = 0;
      if (a !== null && g) pct = Math.min(150, Math.round((a / g) * 100));
      else if (a && g === 0) pct = 150;
      const within = summary.days_within_goal ? summary.days_within_goal[k] : 0;
      return {
        key: k,
        label: MACRO_LABEL[k],
        average: a,
        goal: g,
        pct,
        ceiling,
        over: a !== null && g !== null && (ceiling ? a > g : a > g * 1.1),
        within: judged ? `${within} of ${judged} day${judged === 1 ? "" : "s"} ${ceiling ? "at or under" : "within goal"}` : "no goal to judge by",
      };
    });
  }

  /** kcal from each macro, in stacking order: protein at the bottom. */
  const KCAL_PER_G = { protein_g: 4, carbs_g: 4, fat_g: 9, alcohol_g: 7 };

  /**
   * The chart's geometry, in a `width` × `height` box: one slot per day, a bar
   * stacked by kcal from each macro for a LOGGED day and nothing for a gap (a
   * `gap: true` slot, drawn as a faint tick), and the goal's kcal as line
   * segments that break where no goal was in force. Pure numbers; the page
   * draws them as SVG.
   */
  function trendChart(days, width, height, pad) {
    // Room above the tallest bar for the scale's label.
    const top0 = pad === undefined ? 14 : pad;
    const n = Math.max(1, days.length);
    const step = width / n;
    const barW = Math.max(1, step * (n > 40 ? 0.8 : 0.66));
    const kcal = (m) => MACROS.reduce((acc, k) => acc + KCAL_PER_G[k] * (m[k] || 0), 0);
    let top = 0;
    for (const d of days) {
      if (d.logged) top = Math.max(top, kcal(d.totals));
      if (d.goal) top = Math.max(top, kcal(d.goal));
    }
    const yMax = Math.max(500, Math.ceil((top * 1.1) / 500) * 500);
    const y = (v) => height - (v / yMax) * (height - top0);
    const bars = days.map((d, i) => {
      const x = round1(i * step + (step - barW) / 2);
      if (!d.logged) return { date: d.date, x, w: round1(barW), gap: true, segments: [] };
      let base = 0;
      const segments = [];
      for (const k of MACROS) {
        const v = KCAL_PER_G[k] * (d.totals[k] || 0);
        if (v <= 0) continue;
        segments.push({ key: k, y: round1(y(base + v)), h: round1(y(base) - y(base + v)) });
        base += v;
      }
      // The day's kcal as the server reckoned it, so a tooltip matches the Today screen.
      return { date: d.date, x, w: round1(barW), gap: false, kcal: d.totals.kcal !== undefined ? d.totals.kcal : Math.round(base), segments };
    });
    // The goal: one horizontal segment per day, joined across days with the same goal.
    const goalLines = [];
    let run = null;
    days.forEach((d, i) => {
      const v = d.goal ? Math.round(kcal(d.goal)) : null;
      if (v === null) { run = null; return; }
      if (run && run.kcal === v) { run.x2 = round1((i + 1) * step); return; }
      run = { kcal: v, x1: round1(i * step), x2: round1((i + 1) * step), y: round1(y(v)) };
      goalLines.push(run);
    });
    return { bars, goalLines, yMax, yMaxLabel: `${yMax.toLocaleString("en-US")} kcal` };
  }

  /** "Nov 30", for a chart label. */
  function shortDate(date) {
    const d = new Date(`${date}T00:00:00Z`);
    return `${MONTH[d.getUTCMonth()]} ${d.getUTCDate()}`;
  }

  // ── Progress ──────────────────────────────────────────────────────────
  //
  // Three charts over one range: weight (each day's weigh-in, and a trailing
  // 7-day average), kcal per day and protein per day, each against the goal in
  // force that day. Two reads per view — get_log and get_body over the same
  // days — and nothing else: the server decides every number, these pieces
  // only line them up and lay them out. One measure per chart, never two
  // scales on one axis.
  const PROGRESS_RANGES = [14, 30, 90, "all"];
  const PROGRESS_DEFAULT = 30;
  /** The longest span one get_log or get_body call answers, and so what "all" can reach back. */
  const PROGRESS_MAX_DAYS = 366;
  const progressLabel = (r) => (r === "all" ? "All" : r === 14 ? "2 weeks" : r === 30 ? "1 month" : r === 90 ? "3 months" : `${r} days`);
  /**
   * The two reads for a range ending `today`. get_body starts six days earlier
   * so the first day's 7-day average has its week behind it — never past what
   * one call answers. "all" is the most one call answers; the page trims it to
   * the first day with anything recorded.
   */
  function progressRange(today, r) {
    const n = r === "all" ? PROGRESS_MAX_DAYS : r;
    const from = addDays(today, -(n - 1));
    const earliest = addDays(today, -(PROGRESS_MAX_DAYS - 1));
    const bodyFrom = addDays(from, -6) < earliest ? earliest : addDays(from, -6);
    return { log: { from, to: today }, body: { from: bodyFrom, to: today } };
  }

  /**
   * The trailing 7-day average of DAILY weights, for each of `dates`: the
   * mean of the daily weights from six days before it to that day, or null
   * when none of those seven days has a weigh-in. A day weighed three times
   * counts once, as in get_body's weekly averages. `days` is get_body's
   * `days` (only days with something recorded). A day with no weigh-in of
   * its own still has an average while its week has one, so the line runs
   * through a skipped morning and breaks only after a week without any.
   */
  function movingAverage(days, dates, window) {
    const w = window || 7;
    const weight = new Map(days.filter((d) => typeof d.weight === "number").map((d) => [d.date, d.weight]));
    return dates.map((date) => {
      let sum = 0, n = 0;
      for (let k = 0; k < w; k++) {
        const v = weight.get(addDays(date, -k));
        if (v !== undefined) { sum += v; n += 1; }
      }
      return { date, weight: weight.has(date) ? weight.get(date) : null, average: n ? round1(sum / n) : null, count: n };
    });
  }

  /** Every date from `from` to `to`, inclusive. */
  function dateSpan(from, to) {
    const out = [];
    for (let d = from; d <= to && out.length < 1000; d = addDays(d, 1)) out.push(d);
    return out;
  }

  /**
   * The view's data: one row per day of the range. `log` is get_log's answer,
   * `body` get_body's. For "all" the range starts at the first day with
   * anything logged or weighed (or stays as asked when there is nothing).
   * A day with nothing logged has `kcal: null` — a gap, never a zero.
   */
  function progressData(log, body, r) {
    let from = log.from;
    const to = log.to;
    const bodyDays = (body && Array.isArray(body.days)) ? body.days : [];
    if (r === "all") {
      const firsts = [];
      const logged = log.days.find((d) => d.logged);
      if (logged) firsts.push(logged.date);
      const weighed = bodyDays.find((d) => typeof d.weight === "number" && d.date >= from);
      if (weighed) firsts.push(weighed.date);
      if (firsts.length) from = firsts.sort()[0];
    }
    const span = dateSpan(from, to);
    const avg = new Map(movingAverage(bodyDays, span).map((p) => [p.date, p]));
    const logByDate = new Map(log.days.map((d) => [d.date, d]));
    const days = span.map((date) => {
      const l = logByDate.get(date);
      const w = avg.get(date);
      const goal = l && l.goal ? l.goal : null;
      // Within 10% is judged on the UNROUNDED totals, as get_log does
      // (withinOf, with its epsilon): protein takes get_log's own verdict when
      // it gave one, and kcal, which get_log does not judge, the same rule.
      const kcalRaw = l && l.logged ? (l.totals.kcal !== undefined ? l.totals.kcal : kcalOf(pick(l.totals))) : null;
      const kcalGoalRaw = goal ? (goal.kcal !== undefined ? goal.kcal : kcalOf(pick(goal))) : null;
      const near = (t, g) => Math.abs(t - g) <= g * 0.1 + 1e-9;
      const served = l && l.within_goal && typeof l.within_goal.protein_g === "boolean" ? l.within_goal.protein_g : null;
      return {
        date,
        weight: w.weight,
        average: w.average,
        kcal: l && l.logged ? Math.round(l.totals.kcal !== undefined ? l.totals.kcal : kcalOf(pick(l.totals))) : null,
        protein: l && l.logged ? round1(l.totals.protein_g) : null,
        kcalGoal: goal ? Math.round(goal.kcal !== undefined ? goal.kcal : kcalOf(pick(goal))) : null,
        proteinGoal: goal ? round1(goal.protein_g) : null,
        kcalWithin: kcalRaw !== null && kcalGoalRaw !== null ? near(kcalRaw, kcalGoalRaw) : null,
        proteinWithin: l && l.logged && goal ? (served !== null ? served : near(l.totals.protein_g, goal.protein_g)) : null,
      };
    });
    const unit = (body && body.units && body.units.weight) || "kg";
    return { from, to, unit, days, stats: progressStats(days) };
  }

  const meanOf = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  /**
   * The headline numbers. Weight: the latest 7-day average and its change
   * from the first one in the range. kcal and protein: the average over
   * LOGGED days against the average goal over those same days (like for
   * like), and on how many of them the day was within goal by get_log's rule
   * (within 10%).
   */
  function progressStats(days) {
    const weighed = days.filter((d) => d.average !== null);
    const first = weighed[0], last = weighed[weighed.length - 1];
    const macro = (k, g) => {
      const logged = days.filter((d) => d[k] !== null);
      const judged = logged.filter((d) => d[g] !== null);
      const within = judged.filter((d) => d[`${k}Within`] === true).length;
      const a = meanOf(logged.map((d) => d[k]));
      const ga = meanOf(judged.map((d) => d[g]));
      const ja = meanOf(judged.map((d) => d[k]));
      return {
        logged: logged.length,
        judged: judged.length,
        within,
        average: a === null ? null : round1(a),
        averageOnJudged: ja === null ? null : round1(ja),
        goal: ga === null ? null : round1(ga),
      };
    };
    return {
      days: days.length,
      weighIns: days.filter((d) => d.weight !== null).length,
      latestAverage: last ? last.average : null,
      latestDate: last ? last.date : null,
      change: first && last && first !== last ? round1(last.average - first.average) : null,
      kcal: macro("kcal", "kcalGoal"),
      protein: macro("protein", "proteinGoal"),
    };
  }

  /** "+1.2", "−0.8", "±0" — a change, with a real minus sign. */
  function signed(n) {
    if (n === null || n === undefined) return "";
    const r = round1(n);
    if (r === 0) return "±0";
    return r > 0 ? `+${r}` : `−${Math.abs(r)}`;
  }

  /** Round axis values: a step of 1, 2, 2.5 or 5 × 10^k giving about `count` ticks over [lo, hi]. */
  function niceTicks(lo, hi, count) {
    const c = count || 4;
    if (!(hi > lo)) { const pad = Math.abs(lo) * 0.05 || 1; lo -= pad; hi += pad; }
    const raw = (hi - lo) / c;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || 10 * mag;
    const start = Math.floor(lo / step) * step;
    const end = Math.ceil(hi / step) * step;
    const ticks = [];
    for (let v = start; v <= end + step / 2; v += step) ticks.push(Math.round(v * 1000) / 1000);
    return { min: start, max: end, step, ticks };
  }

  /**
   * One chart's geometry in a `width` × `height` box. `days` are
   * progressData's rows; `kind` is "weight" (a dot per weigh-in and the 7-day
   * average as a line, the axis fitted to the weights) or "kcal" / "protein"
   * (a bar per logged day from zero, and the goal as a dashed line that
   * breaks where no goal was in force). Every day has a slot of the same
   * width, so the three charts line up date for date.
   */
  function progressChart(days, kind, width, height) {
    const L = 40, R = 6, T = 8, B = 20;
    const pw = width - L - R, ph = height - T - B;
    const n = Math.max(1, days.length);
    const step = pw / n;
    const cx = (i) => round1(L + (i + 0.5) * step);
    const key = kind === "weight" ? "weight" : kind;
    const goalKey = kind === "kcal" ? "kcalGoal" : kind === "protein" ? "proteinGoal" : null;
    const vals = [];
    for (const d of days) {
      if (kind === "weight") { if (d.weight !== null) vals.push(d.weight); if (d.average !== null) vals.push(d.average); }
      else { if (d[key] !== null) vals.push(d[key]); if (d[goalKey] !== null) vals.push(d[goalKey]); }
    }
    let scale;
    if (kind === "weight") scale = vals.length ? niceTicks(Math.min(...vals), Math.max(...vals), 4) : niceTicks(0, 1, 4);
    else scale = niceTicks(0, Math.max(kind === "kcal" ? 500 : 50, ...vals) * 1.05, 4);
    const y = (v) => round1(T + ph - ((v - scale.min) / (scale.max - scale.min)) * ph);
    const out = { kind, width, height, plot: { x: L, y: T, w: round1(pw), h: ph }, step: round1(step), ticks: scale.ticks.map((v) => ({ value: v, y: y(v) })) };
    if (kind === "weight") {
      out.dots = [];
      // The average as one path, broken (a new M) after a day with none.
      let d = "", run = 0, points = 0, last = null;
      days.forEach((day, i) => {
        if (day.weight !== null) out.dots.push({ date: day.date, x: cx(i), y: y(day.weight) });
        if (day.average === null) { run = 0; return; }
        d += `${run ? "L" : "M"}${cx(i)},${y(day.average)}`;
        run += 1;
        points += 1;
        last = `${cx(i)},${y(day.average)}`;
      });
      out.line = points > 1 ? d : "";
      out.single = points === 1 ? last : null;
    } else {
      const barW = Math.max(1, round1(step * (n > 60 ? 0.85 : 0.66)));
      out.bars = [];
      days.forEach((d, i) => {
        if (d[key] === null) return;
        const top = y(d[key]);
        out.bars.push({ date: d.date, x: round1(cx(i) - barW / 2), w: barW, y: top, h: round1(T + ph - top) });
      });
      out.goalLines = [];
      let run = null;
      days.forEach((d, i) => {
        const v = d[goalKey];
        if (v === null) { run = null; return; }
        if (run && run.value === v) { run.x2 = round1(L + (i + 1) * step); return; }
        run = { value: v, x1: round1(L + i * step), x2: round1(L + (i + 1) * step), y: y(v) };
        out.goalLines.push(run);
      });
    }
    return out;
  }

  /** The day under an x position in the chart's own units, clamped to the range. */
  function progressIndexAt(x, chart, count) {
    const i = Math.floor((x - chart.plot.x) / ((chart.plot.w) / Math.max(1, count)));
    return Math.max(0, Math.min(count - 1, i));
  }

  /** The hover readout for one day: a title and one line per measure. */
  function progressTip(day, kind, unit) {
    const lines = [];
    if (kind === "weight") {
      lines.push(day.weight !== null ? `Weigh-in ${day.weight} ${unit}` : "No weigh-in");
      if (day.average !== null) lines.push(`7-day avg ${day.average} ${unit}`);
    } else {
      const v = kind === "kcal" ? day.kcal : day.protein;
      const g = kind === "kcal" ? day.kcalGoal : day.proteinGoal;
      const u = kind === "kcal" ? " kcal" : " g protein";
      if (v === null) lines.push("Nothing logged");
      else lines.push(`${Math.round(v).toLocaleString("en-US")}${u}`);
      if (g !== null) lines.push(`Goal ${Math.round(g).toLocaleString("en-US")}${v !== null ? ` (${signed(Math.round(v - g))})` : ""}`);
    }
    const d = new Date(`${day.date}T00:00:00Z`);
    return { title: `${WEEKDAY[d.getUTCDay()]} ${MONTH[d.getUTCMonth()]} ${d.getUTCDate()}`, lines };
  }

  // ── Writes (ops) and the day the page draws ───────────────────────────
  //
  // An op is one tool call the page made, kept until a fresh `get_day` for its
  // date has come back AFTER it landed. Shapes:
  //
  //   {kind: "log",    seq, date, slot, entries: [optimistic entry…], call}
  //   {kind: "update", seq, id, from: entry, to: entry, call}
  //
  // and `status`: "pending" | "done" | "failed". A log's entries carry the
  // CLIENT-GENERATED ids it sends, so a retry is the same call and the server
  // logs nothing twice (`log_entries` is idempotent on an item id). An update
  // sends absolute values — an amount, a slot, `deleted: true` — so sending it
  // twice lands in the same place.

  /** The dates an op touches: a move to another day touches both. */
  function opDates(op) {
    if (op.kind === "log") return [op.date];
    return op.from.date === op.to.date ? [op.to.date] : [op.from.date, op.to.date];
  }
  /** The entry ids an op touches. */
  function opIds(op) {
    return op.kind === "log" ? op.entries.map((e) => e.id) : [op.id];
  }

  /**
   * The day as drawn: the server's entries for `date`, with every op applied
   * in order. Each entry carries `status` — "ok", "pending" or "failed" — the
   * worst of the ops that touched it, which is what puts the retry chip on it.
   */
  function applyOps(serverEntries, ops, date) {
    const byId = new Map();
    for (const e of serverEntries || []) byId.set(e.id, { ...e, status: "ok" });
    const worse = (a, b) => (a === "failed" || b === "failed" ? "failed" : a === "pending" || b === "pending" ? "pending" : "ok");
    const stOf = (op) => (op.status === "done" ? "ok" : op.status);
    for (const op of ops) {
      if (op.kind === "log") {
        for (const e of op.entries) {
          const cur = byId.get(e.id);
          // A landed log whose entry the server already returned is the server's.
          if (cur) { cur.status = worse(cur.status, stOf(op)); continue; }
          if (e.date === date) byId.set(e.id, { ...e, status: stOf(op) });
        }
      } else if (op.kind === "update") {
        const cur = byId.get(op.id);
        const base = cur || (op.from.date === date || op.to.date === date ? { ...op.from, status: "ok" } : null);
        if (!base) continue;
        // A FAILED update is not drawn: the entry stays as it was, with the
        // retry chip. Drawing it would hide a failed delete or move — the one
        // row that has to carry the chip.
        const next = op.status === "failed" ? { ...base, status: "failed" } : { ...base, ...op.to, status: worse(base.status, stOf(op)) };
        byId.set(op.id, next);
      }
    }
    return [...byId.values()].filter((e) => !e.deleted && e.date === date);
  }

  /**
   * The next write to send: the first pending op that touches no entry an
   * EARLIER op failed on. A failed write is a barrier for later writes to the
   * same entries, so a retry never lands after — and undoes — a newer write.
   * Writes to other entries carry on.
   */
  function nextOp(ops) {
    const blocked = new Set();
    for (const op of ops) {
      const ids = opIds(op);
      if (op.status === "failed") { for (const id of ids) blocked.add(id); continue; }
      if (op.status !== "pending") continue;
      if (ids.some((id) => blocked.has(id))) { for (const id of ids) blocked.add(id); continue; }
      return op;
    }
    return null;
  }

  /**
   * Everything the Today screen draws for one day, from the server's
   * `get_day` result and the ops: per-slot entries and totals, the day's
   * totals and what is left, and each slot's chips with what is already
   * logged taken out of the usuals.
   */
  function dayModel(serverDay, ops, opts) {
    const date = serverDay.date;
    const serverEntries = SLOTS.flatMap((s) => ((serverDay.slots && serverDay.slots[s] && serverDay.slots[s].entries) || []));
    const mine = ops.filter((op) => opDates(op).includes(date));
    const entries = applyOps(serverEntries, mine, date);
    const goal = serverDay.goal || null;
    const totals = totalsOf(entries);
    const slots = {};
    for (const s of SLOTS) {
      const inSlot = entries.filter((e) => e.slot === s);
      const sugg = (serverDay.slots && serverDay.slots[s] && serverDay.slots[s].suggestions) || { repeat: null, usuals: [] };
      const logged = new Set(inSlot.map((e) => e.ref_id).filter(Boolean));
      const repeat = sugg.repeat && sugg.repeat.items && sugg.repeat.items.length ? sugg.repeat : null;
      // Once every library item of the repeated meal is logged here, the chip goes: a second tap would log it twice.
      const repeated = repeat && repeat.items.some((i) => i.ref_id) && repeat.items.every((i) => !i.ref_id || logged.has(i.ref_id));
      slots[s] = {
        entries: inSlot,
        totals: totalsOf(inSlot),
        repeat: repeated ? null : repeat,
        usuals: (sugg.usuals || []).filter((u) => !u.ref_id || !logged.has(u.ref_id)).slice(0, 6),
      };
    }
    const today = opts && opts.today;
    const expanded = (opts && opts.expanded) || defaultExpanded(date, today, opts && opts.minutes, slots);
    return { date, goal, totals, remaining: remainingOf(totals, goal), bars: bars(totals, goal), slots, expanded };
  }

  /** Which slots start open: on today, the one for the time; on another day, every slot with entries (or breakfast). */
  function defaultExpanded(date, today, minutes, slots) {
    if (date === today && typeof minutes === "number") return [slotAt(minutes)];
    const withEntries = SLOTS.filter((s) => slots[s].entries.length > 0);
    return withEntries.length ? withEntries : [];
  }

  function remainingOf(totals, goal) {
    if (!goal) return null;
    const out = {};
    for (const k of MACROS) out[k] = round1(goal[k] - totals[k]);
    out.kcal = kcalOf(goal) - totals.kcal;
    return out;
  }

  /**
   * The four headline bars. Protein, carbs and fat fill toward their goal and
   * say what is left ("62 to go") or how far over; alcohol is a CEILING, its
   * bar fills toward the ceiling and turns amber once over it.
   */
  function bars(totals, goal) {
    return MACROS.map((k) => {
      const t = round1(totals[k]);
      const g = goal ? round1(goal[k]) : null;
      const ceiling = k === "alcohol_g";
      let pct = 0;
      if (g && g > 0) pct = Math.min(100, Math.round((t / g) * 100));
      else if (g === 0 && ceiling) pct = t > 0 ? 100 : 0;
      let note = "";
      let tone = "ok";
      if (g === null) note = "no goal";
      else if (ceiling) {
        if (t > g) { tone = "over"; note = `${round1(t - g)} g over`; }
        else note = "ceiling";
      } else if (t > g) { tone = "over-goal"; note = `${round1(t - g)} over`; }
      else note = `${round1(g - t)} to go`;
      return { key: k, label: MACRO_LABEL[k], total: t, goal: g, pct, note, tone, ceiling };
    });
  }

  /**
   * Drop the ops the server's days already reflect: a landed op is dropped
   * once EVERY date it touches has been read by a `get_day` that STARTED after
   * it landed (a read that started earlier may not have seen it). `readAt`
   * maps a date to the tick its latest completed read started at; `doneAt` is
   * the tick an op landed at. The page counts ticks, so they never tie.
   */
  function settle(ops, readAt) {
    return ops.filter((op) => !(op.status === "done" && opDates(op).every((d) => readAt[d] !== undefined && readAt[d] > op.doneAt)));
  }

  // ── Building ops ──────────────────────────────────────────────────────

  /**
   * An optimistic entry for logging `item` (a library item or a suggestion)
   * at an amount. `item.per_serving` is a library item's; a suggestion carries
   * `macros` already scaled to its amount.
   */
  function entryFor(id, date, slot, src, amount, unit) {
    let macros, grams = null, kind, refId, name;
    if (src.per_serving) {
      const s = scaleItem(src, amount, unit);
      if (!s) return null;
      macros = s.macros; grams = s.grams;
      kind = src.kind === "recipe" ? "recipe" : src.kind === "drink" ? "drink" : "food";
      refId = src.id;
      name = src.brand ? `${src.name} (${src.brand})` : src.name;
    } else {
      // A suggestion: its macros are already for its own amount.
      macros = pick(src.macros);
      kind = src.kind === "quick" ? "quick" : src.kind === "recipe" ? "recipe" : src.kind === "drink" ? "drink" : "food";
      refId = src.ref_id || null;
      name = src.name;
    }
    const m = withKcal(macros);
    return { id, rev: 1, date, slot, kind, ref_id: refId, name, amount, unit, grams, ...m, deleted: false };
  }

  /** A `log_entries` item for an optimistic entry. */
  function logItem(e) {
    if (e.kind === "quick" || !e.ref_id) {
      return { id: e.id, quick: { protein_g: e.protein_g, carbs_g: e.carbs_g, fat_g: e.fat_g, alcohol_g: e.alcohol_g, name: e.name } };
    }
    const key = e.kind === "recipe" ? "recipe_id" : "food_id";
    return { id: e.id, [key]: e.ref_id, amount: e.amount, unit: e.unit };
  }

  /** A log op: entries logged together into one slot of one day, as ONE `log_entries` call. */
  function logOp(seq, date, slot, entries, extraCalls) {
    return {
      kind: "log",
      seq,
      date,
      slot,
      entries,
      status: "pending",
      calls: [
        ...(extraCalls || []),
        { name: "log_entries", arguments: { date, slot, items: entries.map(logItem), written_by: "app" } },
      ],
    };
  }

  /** An update op from an entry as it stands to the same entry with `patch` applied. */
  function updateOp(seq, from, to) {
    const args = { id: from.id, written_by: "app" };
    if (to.amount !== from.amount || to.unit !== from.unit) { args.amount = to.amount; args.unit = to.unit; }
    if (to.slot !== from.slot) args.slot = to.slot;
    if (to.date !== from.date) args.date = to.date;
    if (!!to.deleted !== !!from.deleted) args.deleted = !!to.deleted;
    const strip = ({ status, ...rest }) => rest;
    return { kind: "update", seq, id: from.id, from: strip(from), to: strip(to), status: "pending", calls: [{ name: "update_entry", arguments: args }] };
  }
  /** Whether an update op changes anything. */
  const updateChanges = (op) => Object.keys(op.calls[0].arguments).some((k) => k !== "id" && k !== "written_by");

  /** The op that undoes a landed (or pending) op, or null. Undo is itself a write. */
  function undoOp(seq, op) {
    if (op.kind === "log") {
      return op.entries.map((e, i) => updateOp(seq + i, { ...e, deleted: false }, { ...e, deleted: true }));
    }
    return [updateOp(seq, op.to, { ...op.from })];
  }

  /** The toast text for an op. */
  function opMessage(op) {
    if (op.kind === "log") {
      return op.entries.length === 1 ? `Logged ${op.entries[0].name}` : `Logged ${op.entries.length} items to ${SLOT_LABEL[op.slot].toLowerCase()}`;
    }
    if (op.to.deleted && !op.from.deleted) return `Deleted ${op.to.name}`;
    if (!op.to.deleted && op.from.deleted) return `Restored ${op.to.name}`;
    if (op.to.date !== op.from.date) return `Moved ${op.to.name} to ${op.to.date}`;
    if (op.to.slot !== op.from.slot) return `Moved ${op.to.name} to ${SLOT_LABEL[op.to.slot].toLowerCase()}`;
    return `${op.to.name}: ${amountLabel(op.to.amount, op.to.unit)}`;
  }

  // ── Goal ──────────────────────────────────────────────────────────────
  /** Four gram fields as `set_goal` arguments, or an error string. */
  function parseGoal(fields) {
    const out = {};
    for (const k of MACROS) {
      const raw = String(fields[k] === undefined || fields[k] === null ? "" : fields[k]).trim();
      if (raw === "" && k === "alcohol_g") { out[k] = 0; continue; }
      const n = Number(raw);
      if (raw === "" || !Number.isFinite(n) || n < 0) return { error: `${MACRO_LABEL[k]} must be a number of grams, 0 or more.` };
      out[k] = round1(n);
    }
    return { goal: out };
  }
  /** "2,300 kcal · 28% P 38% C 29% F" — what a goal adds up to. */
  function goalSummary(g) {
    const kcal = kcalOf(g);
    if (!kcal) return "0 kcal";
    const pct = (n) => Math.round((n / kcal) * 100);
    const parts = [`${pct(4 * g.protein_g)}% P`, `${pct(4 * g.carbs_g)}% C`, `${pct(9 * g.fat_g)}% F`];
    if (g.alcohol_g > 0) parts.push(`${pct(7 * g.alcohol_g)}% A`);
    return `${kcal.toLocaleString("en-US")} kcal · ${parts.join(" ")}`;
  }

  /** A quick add (or custom drink) form as macros, or an error string. */
  function parseQuick(fields) {
    const out = {};
    for (const k of MACROS) {
      const raw = String(fields[k] === undefined || fields[k] === null ? "" : fields[k]).trim();
      if (raw === "") { out[k] = 0; continue; }
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) return { error: `${MACRO_LABEL[k]} must be a number of grams, 0 or more.` };
      out[k] = round1(n);
    }
    if (!MACROS.some((k) => out[k] > 0)) return { error: "Enter at least one macro." };
    return { macros: out, name: String(fields.name || "").trim() };
  }

  // ── The body log ──────────────────────────────────────────────────────
  /** How many weeks the Body screen reads: one get_body call, Monday-start weeks. */
  const BODY_WEEKS = 8;
  const TAPE = ["waist", "hips", "chest", "neck", "arm", "thigh", "calf"];
  const METRIC_LABEL = { weight: "Weight", body_fat: "Body fat", waist: "Waist", hips: "Hips", chest: "Chest", neck: "Neck", arm: "Arm", thigh: "Thigh", calf: "Calf" };
  /** The Monday of the week `date` is in — the server's default `week_start`. */
  function mondayOf(date) {
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    return addDays(date, -((dow + 6) % 7));
  }
  /** The get_body arguments for the Body screen: whole weeks back from this one, through today. */
  const bodyRange = (today) => ({ from: addDays(mondayOf(today), -7 * (BODY_WEEKS - 1)), to: today });
  /**
   * A typed reading: "82.4", "82,4", " 180 ". Greater than 0, under the
   * server's ceiling for its unit; body fat under 100. Returns { value } or { error } — never a guessed number.
   */
  function parseReading(text, metric, unit) {
    const t = String(text == null ? "" : text).trim().replace(",", ".");
    if (!t) return { error: "Type a number." };
    if (!/^\d+(\.\d+)?$/.test(t)) return { error: `"${t}" is not a number.` };
    const value = Number(t);
    if (!(value > 0)) return { error: "It must be more than 0." };
    if (metric === "body_fat" && value >= 100) return { error: "Body fat is a percentage, under 100." };
    const ceiling = READING_CEILING[unit];
    if (ceiling && value >= ceiling) return { error: `${value} ${unit} looks like a typo; check the number and the unit.` };
    return { value };
  }
  /** The server's typo guard (`tools.ts` MEASUREMENT_CEILING). */
  const READING_CEILING = { kg: 700, lb: 1500, cm: 300, in: 120, "%": 100 };
  /** "82.4 kg", or "—" for no number. */
  const bodyValue = (v, unit) => (v === null || v === undefined ? "—" : `${round1(v)}${unit === "%" ? "%" : ` ${unit}`}`);
  /** "−0.6 lb", "+0.4 lb", "±0 lb", or "" when there is nothing to compare. */
  function changeText(n, unit) {
    if (n === null || n === undefined) return "";
    const r = round1(n);
    return `${r > 0 ? "+" : r < 0 ? "−" : "±"}${Math.abs(r)} ${unit}`;
  }
  /** "Front ✓ · Side ✓ · Back —". */
  const photoLine = (p) => ["front", "side", "back"].map((k) => `${k[0].toUpperCase()}${k.slice(1)} ${p && p[k] ? "✓" : "—"}`).join(" · ");
  /** Minutes past midnight as HH:MM, the time a weigh-in is stamped with. */
  const hhmm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  /** An https link, or an error. The server checks it again. */
  function parseLink(text) {
    const t = String(text == null ? "" : text).trim();
    if (!/^https:\/\/\S+$/i.test(t)) return { error: "Paste an https link to the photo, such as its Drive link." };
    return { link: t };
  }

  /** An id for a write: `a_` and 16 base-36 characters from `rand` (the page passes crypto.getRandomValues). */
  function makeId(randomBytes) {
    const chars = "0123456789abcdefghijklmnopqrstuvwxyz";
    let s = "a_";
    for (let i = 0; i < 16; i++) s += chars[randomBytes[i] % 36];
    return s;
  }

  return {
    SLOTS, SLOT_LABEL, MACROS, MACRO_LABEL, MACRO_SHORT, CHIPS, CHIP_LABEL, DRINK_PRESETS,
    round1, round2, kcalOf, withKcal, totalsOf, isDate, addDays, localNow, slotAt, dayTitle, relativeDay, repeatLabel,
    parseRoute, buildRoute, amountLabel, shortAmount, stepAmount, macroLine, scaleItem, rescaleEntry, weightUnit,
    alcoholGrams, drinkFood, foodAsItem, filterLibrary, defaultAmount,
    recipeStatus, recipeBadge, ingredientSub, syncSummary,
    TREND_RANGES, trendRange, trendRows, trendChart, shortDate, KCAL_PER_G,
    PROGRESS_RANGES, PROGRESS_DEFAULT, PROGRESS_MAX_DAYS, progressLabel, progressRange, movingAverage, dateSpan, progressData, progressStats,
    signed, niceTicks, progressChart, progressIndexAt, progressTip,
    FATSECRET, namesFatSecret, SOURCE_LABEL, sourceLine, dbUnits, dbStart, dbScale, dbStep, dbName, dbPlan, restaurantPlan, rangeText,
    opDates, opIds, applyOps, nextOp, dayModel, bars, remainingOf, settle,
    BODY_WEEKS, TAPE, METRIC_LABEL, mondayOf, bodyRange, parseReading, bodyValue, changeText, photoLine, hhmm, parseLink,
    entryFor, logItem, logOp, updateOp, updateChanges, undoOp, opMessage, parseGoal, goalSummary, parseQuick, makeId,
  };
})();
