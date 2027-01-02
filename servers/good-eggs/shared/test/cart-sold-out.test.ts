// A line that sells out AFTER it was added (FORK.md #16).
//
// An add lands while the product is in stock, and the product sells out for the
// basket's delivery day later. Good Eggs keeps the line in the basket, leaves it
// out of every total, and moves it to a "Not Available" section drawn with
// different markup. get_cart listed it like any other line, and remove_from_cart
// could not find it.
//
// The products here are made up. The payload shape and the "Not Available" row's
// markup are what www.goodeggs.com serves.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  GoodEggsClient,
  setSharedBrowserProvider,
  createRegisterTools,
  cartItemsFromStoreData,
  reconcileAddResult,
  productAvailabilityFromStoreData,
  unavailableAddMessage,
} from '../src/index.js';
import { renderPage } from './fixtures/page.mjs';

const BASE_URL = 'https://www.goodeggs.com';
const DAY = '2026-11-07'; // a Saturday
const BOWL_ID = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const SOUP_ID = 'aaaaaaaaaaaaaaaaaaaaaaa2';
const BOWL_PATH = `/examplekitchen/smoky-lentil-bowl/${BOWL_ID}`;
const BOWL_URL = `${BASE_URL}${BOWL_PATH}`;

type Days = Record<string, { status: string; quantity: number }> | undefined;

const IN_STOCK: Days = { [DAY]: { status: 'available', quantity: 40 } };
const SOLD_OUT: Days = {
  [DAY]: { status: 'soldout', quantity: 0 },
  '2026-11-08': { status: 'soldout', quantity: 0 },
  '2026-11-11': { status: 'available', quantity: 12 },
};

/** A signed-in two-line basket: the bowl at `bowlDays`, and a soup in stock. */
function storeData(bowlDays: Days, { day = DAY as string | null, bowlQuantity = 1 } = {}) {
  // Good Eggs leaves a line it will not deliver out of `lineItemTotals`.
  const counted = bowlDays?.[DAY]?.status === 'available';
  const line = (id: string, quantity: number) => ({
    id: `basket-item:${id}`,
    product: { id },
    quantity,
    shouldSubscribe: false,
  });
  return {
    user: { id: 'u1' },
    currentFulfillmentDay: day,
    products: {
      [BOWL_ID]: {
        id: BOWL_ID,
        name: 'Smoky Lentil Bowl',
        retailPrice: 1000,
        retailUnits: '14 oz',
        url: BOWL_PATH,
        currentProducer: { name: 'Example Kitchen' },
        ...(bowlDays ? { availabilitiesByDay: bowlDays } : {}),
      },
      [SOUP_ID]: {
        id: SOUP_ID,
        name: 'Example Carrot Soup',
        retailPrice: 700,
        retailUnits: '24 oz',
        url: `/examplekitchen/example-carrot-soup/${SOUP_ID}`,
        currentProducer: { name: 'Example Kitchen' },
        availabilitiesByDay: IN_STOCK,
      },
    },
    basket: {
      _id: 'b1',
      items: [...(bowlQuantity > 0 ? [line(BOWL_ID, bowlQuantity)] : []), line(SOUP_ID, 2)],
      totals: {
        subtotal: 1400 + (counted ? 1000 * bowlQuantity : 0),
        lineItemTotals: {
          ...(counted ? { [`basket-item:${BOWL_ID}`]: { subtotal: 1000 * bowlQuantity } } : {}),
          [`basket-item:${SOUP_ID}`]: { subtotal: 1400 },
        },
      },
    },
  };
}

async function getCartText(data: ReturnType<typeof storeData>): Promise<string> {
  const client = {
    initialize: async () => {},
    getBasket: async () => ({
      items: cartItemsFromStoreData(data as never, BASE_URL),
      subtotalCents: data.basket.totals.subtotal,
      source: 'json',
      signedIn: true,
    }),
  };
  const handlers = new Map();
  createRegisterTools(
    () => client as never,
    async () => client as never
  )({ setRequestHandler: (schema: unknown, fn: unknown) => handlers.set(schema, fn) } as never);
  const result = await handlers.get(CallToolRequestSchema)({
    params: { name: 'get_cart', arguments: {} },
  });
  return result.content[0].text;
}

// ---------------------------------------------------------------------------
// get_cart
// ---------------------------------------------------------------------------

test('get_cart warns, before the list, about a line that sold out after it was added', async () => {
  const text = await getCartText(storeData(SOLD_OUT));
  const warning = text.slice(0, text.indexOf('1. **'));
  assert.match(warning, /NOT AVAILABLE/);
  assert.match(warning, /Smoky Lentil Bowl/);
  assert.match(warning, /sold out/);
  assert.match(warning, /Sat 11\/7/);
  assert.match(warning, /Next available: Wed 11\/11/);
  assert.doesNotMatch(warning, /Carrot Soup/);
  // The missing money is explained rather than left as a bare N/A.
  assert.match(text, /Line subtotal: none \(not counted in the basket subtotal\)/);
  assert.doesNotMatch(text, /Line subtotal: N\/A/);
});

test('get_cart raises no warning when every line can be delivered', async () => {
  const text = await getCartText(storeData(IN_STOCK));
  assert.doesNotMatch(text, /NOT AVAILABLE|UNKNOWN|WARNING/);
  assert.match(text, /Delivery day \(Sat 11\/7\): available/);
});

test('a record with no entry for the delivery day is not available, as the site draws it', async () => {
  const text = await getCartText(
    storeData({ '2026-11-11': { status: 'available', quantity: 12 } })
  );
  assert.match(text, /NOT AVAILABLE/);
  assert.match(text, /NOT AVAILABLE \(not offered\)/);
});

test('a line with no record, or a basket with no delivery day, is UNKNOWN and never in stock', async () => {
  const noRecord = await getCartText(storeData(undefined));
  assert.match(noRecord, /UNKNOWN for 1 of these 2 products/);
  assert.doesNotMatch(noRecord, /NOT AVAILABLE/);

  const noDay = await getCartText(storeData(SOLD_OUT, { day: null }));
  assert.match(noDay, /UNKNOWN for 2 of these 2 products/);
  assert.doesNotMatch(noDay, /NOT AVAILABLE|: available/);
});

test('get_cart warns when fewer units are left than the cart holds', async () => {
  const text = await getCartText(
    storeData({ [DAY]: { status: 'available', quantity: 1 } }, { bowlQuantity: 3 })
  );
  assert.match(text, /only 1 left.*cart holds 3/);
  assert.doesNotMatch(text, /NOT AVAILABLE/);
});

// ---------------------------------------------------------------------------
// add_to_cart
// ---------------------------------------------------------------------------

test('"already in your cart" says so when the line it found has sold out', () => {
  const result = reconcileAddResult({
    groceryUrl: BOWL_URL,
    requestedQuantity: 1,
    itemName: 'Smoky Lentil Bowl',
    priorQuantity: 1,
    priorQuantityKnown: true,
    cartItems: cartItemsFromStoreData(storeData(SOLD_OUT) as never, BASE_URL),
    addSent: false,
    cartReadable: true,
  });
  assert.match(result.message, /already in your cart at quantity 1/);
  assert.match(result.message, /sold out for Sat 11\/7/);
});

test('a top-up that did not land says the units already held will not arrive', () => {
  for (const addSent of [true, false]) {
    const result = reconcileAddResult({
      groceryUrl: BOWL_URL,
      requestedQuantity: 3,
      itemName: 'Smoky Lentil Bowl',
      priorQuantity: 1,
      priorQuantityKnown: true,
      cartItems: cartItemsFromStoreData(storeData(SOLD_OUT) as never, BASE_URL),
      addSent,
      cartReadable: true,
    });
    assert.equal(result.success, false);
    assert.match(result.message, /still 1, below the requested 3/);
    assert.match(result.message, /sold out for Sat 11\/7.*Remove or replace it/);
    assert.doesNotMatch(result.message, /may need to be selected/);
  }
});

test('the sold-out refusal says the units already held will not arrive', () => {
  const availability = productAvailabilityFromStoreData(storeData(SOLD_OUT) as never, BOWL_ID)!;
  const held = unavailableAddMessage('Smoky Lentil Bowl', availability, 1);
  assert.match(held, /Your cart still holds 1.*Do not count on what is in the cart arriving/);
  assert.doesNotMatch(unavailableAddMessage('Smoky Lentil Bowl', availability), /arriving/);
});

// ---------------------------------------------------------------------------
// remove_from_cart
// ---------------------------------------------------------------------------

/**
 * A page that draws the sold-out line the way Good Eggs does: a row with no
 * `data-product-id`, identified only by its product link.
 */
class SoldOutPage {
  currentUrl = 'about:blank';
  bowl = 2;
  clicks = 0;

  async goto(url: string) {
    this.currentUrl = url;
  }
  async waitForTimeout() {}
  async fill() {}
  async click() {}
  async waitForURL() {
    this.currentUrl = `${BASE_URL}/home?recently-logged-in=true`;
  }
  url() {
    return this.currentUrl;
  }
  isClosed() {
    return false;
  }
  async $() {
    return null;
  }
  async content() {
    return renderPage(storeData(SOLD_OUT, { bowlQuantity: this.bowl }));
  }
  async $$(selector: string) {
    const drawn =
      this.bowl > 0 &&
      selector.includes('.unavailable-basket-item') &&
      selector.includes(`a[href*="${BOWL_ID}"]`);
    if (!drawn) return [];
    const remove = {
      click: async () => {
        this.clicks++;
        this.bowl = 0; // one click removes the whole line, whatever its quantity
      },
    };
    return [
      { $: async (s: string) => (s.includes('.summary-item__remove') ? remove : null), $$: async () => [] },
    ];
  }
  async waitForSelector(selector: string) {
    const [first] = await this.$$(selector);
    if (!first) throw new Error('Timeout 10000ms exceeded.');
    return first;
  }
}

test('remove_from_cart removes a line from the "Not Available" section', async () => {
  const page = new SoldOutPage();
  setSharedBrowserProvider(
    async () =>
      ({
        newContext: async () => ({ newPage: async () => page, close: async () => {} }),
      }) as never
  );
  try {
    const client = new GoodEggsClient({
      username: 'someone@example.com',
      password: 'hunter2',
      headless: true,
      timeout: 30000,
    });
    await client.initialize();
    const result = await client.removeFromCart(BOWL_URL);
    assert.equal(result.message, 'Successfully removed Smoky Lentil Bowl from cart');
    assert.equal(result.success, true);
    assert.equal(page.clicks, 1);
  } finally {
    setSharedBrowserProvider(null);
  }
});
