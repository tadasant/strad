import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { ClientFactory, IGoodEggsClient } from './server.js';
import { isShort } from './availability.js';
import { formatCents } from './basketState.js';
import {
  SEARCH_APP_URI,
  SEARCH_APP_NAME,
  SEARCH_APP_MIME,
  SEARCH_APP_TOOL,
  searchAppToolMeta,
  renderSearchAppHtml,
} from './appUi.js';
import {
  SearchGrocerySchema,
  GetGroceryDetailsSchema,
  GetGroceryNutritionSchema,
  AddToCartSchema,
  GetPastOrderGroceriesSchema,
  AddFavoriteSchema,
  RemoveFavoriteSchema,
  RemoveFromCartSchema,
  type CartItem,
} from './types.js';

// =============================================================================
// TOOL DESCRIPTIONS
// =============================================================================

const SEARCH_GROCERY_DESCRIPTION = `Search for groceries on Good Eggs.

Returns a list of grocery items matching your search query, including:
- Product URL (for use with other tools)
- Product name and brand
- Price information
- Any discounts/deals
- Whether the item is in your favorites

**Example queries:**
- "organic apples"
- "milk"
- "chicken breast"
- "gluten free bread"`;

const GET_FAVORITES_DESCRIPTION = `Get the user's favorite/saved grocery items on Good Eggs.

Returns a list of all items the user has marked as favorites, including:
- Product URL (for use with other tools)
- Product name and brand
- Price information

Requires the user to be logged in.

An error from this tool means the favorites could not be READ — the session
lapsed, or the page did not render. It does NOT mean the user has no favorites.
An empty list is only ever returned when the page confirmed a signed-in session
and it really held nothing.`;

const GET_GROCERY_DETAILS_DESCRIPTION = `Get detailed information about a specific grocery item.

Provide the Good Eggs URL of the item (from search results or favorites).
Returns comprehensive details including:
- Full product name and brand
- Current and original prices, and the unit
- Product description
- Whether it can be ordered for your basket's delivery day, and its status on
  every day Good Eggs lists (available, sold out, unavailable)

Use the delivery-day line to check stock before planning around a product: an
item that is "sold out" or "unavailable" for the delivery day cannot be added
to the cart for it, and add_to_cart will refuse it.

For calories, macros or serving size use get_grocery_nutrition instead.

**Tip:** This tool checks if you're already on the product page to minimize navigation.`;

const GET_GROCERY_NUTRITION_DESCRIPTION = `Get nutrition facts and product photo URLs for one Good Eggs product.

Good Eggs publishes structured nutrition ONLY for products made by its own
kitchen (producer "goodeggskitchen"), in help-center tables that lag the
catalog. Every other product has photos and no nutrition data. So the result
always carries an explicit nutrition.status, plus photo URLs (never image bytes)
that you can download without a session — e.g. to read a label from them.

nutrition.status:
- found — facts from Good Eggs Kitchen's table. sizeMatches: false means the
  row is for another package size; per-serving values hold, servingsPerPackage may not.
- ambiguous — several rows share the name; all are in candidates, pick by size.
- not_in_kitchen_tables — a kitchen product with no row in the tables.
- not_published — not a kitchen product; Good Eggs has no nutrition for it.
  Read the label from the images if one shows it, or look up producer + name +
  retailUnits in a nutrition database.
- unknown — the tables could not be read right now. NOT the same as absent; retry.

A nutrient is a number when the table prints one, the printed text when it
does not ("less than 1"), and null when the cell is blank or the column absent.

Example (abridged):
{"name":"Black Beans","producer":"Good Eggs Kitchen","retailUnits":"10 oz",
 "nutrition":{"status":"found","sizeMatches":true,"facts":{"servingsPerPackage":2.5,
 "servingSize":"113 gr","calories":130,"totalFatG":0.5,"totalCarbohydrateG":23,
 "proteinG":8,...},"matchedRow":{"recipeName":"Black Beans - 10 oz","source":{...}}},
 "images":[{"url":"https://images.goodeggs.com/cdn-cgi/image/width=2000,.../<id>.jpg",
 "originalUrl":"https://images.goodeggs.com/<id>.jpg","alt":"..."}],"imagesNote":"..."}

Use it to: total the macros of a basket; compare protein per dollar; check
serving size before planning portions; fetch a product photo to read its label.

An error means the product page could not be read — nutrition and images are
UNKNOWN, not absent.`;

const ADD_TO_CART_DESCRIPTION = `Add a grocery item to your shopping cart.

Provide:
- grocery_url: The Good Eggs URL of the item to add
- quantity: How many of this item the cart should hold (default: 1). An item
  already in the cart at that quantity or more is left as it is; this tool never
  lowers a quantity.

Returns confirmation of the item added and the resulting cart quantity. After
the add, the basket is re-read to verify the item actually landed, so the result
reflects the true basket state rather than what the add request answered.
Possible outcomes: a confirmed add, a partial add (cart quantity below what was
requested, e.g. Good Eggs caps a product's quantity per order), a genuine
failure (the message says why, e.g. Good Eggs refused the product or a delivery
day still needs to be selected), or an UNVERIFIED result.

A product Good Eggs lists as sold out or unavailable for the basket's delivery
day is refused before anything is sent, with a message naming the status and
the next day it is available, if any. Retrying cannot add it: choose a
substitute, and tell the user about the swap.

An UNVERIFIED result means the basket could not be read back, so the outcome is
unknown. Do not retry a blind add on one — read the cart first, or you will
create duplicates.`;

// The sweep checks exactly these two pages (`searchFreebieGroceries` in
// server.ts, and `test/freebie-scope.test.ts` pins that it visits no others).
// Every result this tool returns names them, so none can be read as a statement
// about the whole catalog.
const FREEBIE_PAGES = 'the Good Eggs homepage and /fresh-picks';

const SEARCH_FREEBIE_GROCERIES_DESCRIPTION = `Look for items priced at $0.00 on two pages: ${FREEBIE_PAGES}.

It does NOT search the catalog. $0.00 promo samples (e.g. "TRY ME!" samples) can
be listed outside those two pages, and may only show up in ordinary
search_for_grocery results. So an empty result means "this check found no $0.00
items on those two pages", not "no free items available". Treat any $0.00 item
in a search_for_grocery result as a freebie too.

Returns each $0.00 item found, with its URL for add_to_cart:
1. **Organic Fuji Apple Sample**
   Brand: Sunrise Orchards
   Price: $0.00
   Discount: FREE
   URL: https://www.goodeggs.com/sunrise-orchards/organic-fuji-apple-sample/<id>`;

const GET_PAST_ORDER_DATES_DESCRIPTION = `Get a list of past order dates from Good Eggs.

Returns a list of previous orders with:
- Delivery date, as Good Eggs names it and as YYYY-MM-DD
- Delivery status
- Order total
- Number of distinct products

Pass either form of the date to get_past_order_groceries to see an order's contents.
Requires the user to be logged in.`;

const GET_PAST_ORDER_GROCERIES_DESCRIPTION = `Get the grocery items from a specific past order.

Provide the past_order_date (from get_list_of_past_order_dates; "2026-09-21", "9/21" and
"Monday, September 21st" all work) to see what was ordered.
Returns a list of items from that order including:
- Product URL
- Product name and brand
- Quantity ordered (e.g., 2 if you ordered 2 of something)
- Unit of sale (e.g., "1 bunch", "1 lb", "15 oz")
- Price at time of order

Useful for reordering frequently purchased items.
Requires the user to be logged in.`;

const ADD_FAVORITE_DESCRIPTION = `Add a grocery item to your favorites.

Provide the Good Eggs URL of the item to add to favorites.
If the item is already in favorites, it will let you know.

Returns confirmation of the action taken.`;

const REMOVE_FAVORITE_DESCRIPTION = `Remove a grocery item from your favorites.

Provide the Good Eggs URL of the item to remove from favorites.
If the item is not in favorites, it will let you know.

Returns confirmation of the action taken.`;

const REMOVE_FROM_CART_DESCRIPTION = `Remove a grocery item from your shopping cart.

Provide the Good Eggs URL of the item to remove from your cart.

Whether the item is in the cart is decided against the basket state Good Eggs
renders into the page, not against the drawn markup, so "item not found in cart"
means the basket really does not contain it. The removal itself is then verified
by re-reading the basket.

It also removes an item that has sold out since it was added.

Returns confirmation of the removal, "item not found in cart", a failure if the
item is still present afterward, or an UNVERIFIED result if the basket could not
be read (in which case the outcome is unknown — read the cart before retrying).`;

const GET_CART_DESCRIPTION = `Get the contents of your Good Eggs shopping cart.

Returns a list of all items currently in your cart, including:
- Product URL (for use with other tools)
- Product name and brand
- Quantity in cart
- Unit size (e.g., "6 count", "24 oz")
- The line subtotal (quantity x unit price), labelled "Line subtotal"
- Whether Good Eggs will deliver it on the basket's delivery day
plus the basket subtotal.

An item can sell out after it was added. Good Eggs keeps it in the cart but leaves
it out of the subtotal. Those items are named in a WARNING above the list. Act on the
warning: remove or replace the item and tell the user. Stock changes, so call
this again right before you report the cart as ready. An item whose availability
could not be read is reported as UNKNOWN, which does not mean in stock.

The read comes from the basket state Good Eggs renders into the page, not from
the drawn markup, so it does not depend on which basket layout the account is
served.

If the basket cannot be read — including when the login has lapsed, where the
page serves a readable but ANONYMOUS basket — this tool returns an ERROR. It
never answers an unreadable basket with "your cart is empty": treat an error as
"unknown", not as "empty", and do not infer that the user removed anything.`;

// =============================================================================
// CART AVAILABILITY (FORK.md #16)
// =============================================================================

/** A line's money, or why there is none: an unavailable line is left out of the totals. */
function lineSubtotal(item: CartItem): string {
  if (item.price) return item.price;
  return item.availability?.state === 'not-available'
    ? 'none (not counted in the basket subtotal)'
    : 'N/A';
}

/** The per-line availability, for every line, so a missing one cannot pass as fine. */
function lineAvailability(item: CartItem): string {
  const a = item.availability;
  const label = `Delivery day${a?.deliveryDay ? ` (${a.deliveryDay})` : ''}`;
  if (a?.state === 'available') {
    return isShort(item)
      ? `${label}: available, but only ${a.unitsLeft} left and your cart holds ${item.quantity}`
      : `${label}: available`;
  }
  if (a?.state === 'not-available') return `${label}: NOT AVAILABLE (${a.reason})`;
  return `${label}: availability UNKNOWN`;
}

/** What has to be acted on, above the list: a long cart buries a per-line note. */
function cartWarnings(items: CartItem[]): string {
  const of = (count: number) =>
    `${count} of these ${items.length} product${items.length === 1 ? '' : 's'}`;
  const out = items.filter((item) => item.availability?.state === 'not-available');
  const short = items.filter(isShort);
  const unknown = items.filter((item) => (item.availability?.state ?? 'unknown') === 'unknown');
  const blocks: string[] = [];

  if (out.length > 0) {
    blocks.push(
      `WARNING: ${of(out.length)} ${out.length === 1 ? 'is' : 'are'} NOT AVAILABLE for your ` +
        `delivery day (${out[0].availability?.deliveryDay}), so do not count on ` +
        `${out.length === 1 ? 'it' : 'them'} arriving. Good Eggs keeps a sold-out item in the ` +
        `cart. Remove or replace ${out.length === 1 ? 'it' : 'them'}, and tell the user:\n` +
        out
          .map((item) => {
            const next = item.availability?.nextAvailableDay;
            return (
              `- ${item.name} (quantity ${item.quantity}): ${item.availability?.reason}.` +
              (next ? ` Next available: ${next}.` : '')
            );
          })
          .join('\n')
    );
  }
  if (short.length > 0) {
    blocks.push(
      `WARNING: Good Eggs lists fewer units than your cart holds:\n` +
        short
          .map(
            (item) =>
              `- ${item.name}: only ${item.availability?.unitsLeft} left, cart holds ${item.quantity}.`
          )
          .join('\n')
    );
  }
  if (unknown.length > 0) {
    blocks.push(
      `Delivery-day availability is UNKNOWN for ${of(unknown.length)}: the page did not say. ` +
        `Do not report ${unknown.length === 1 ? 'it' : 'them'} as in stock.`
    );
  }
  return blocks.map((block) => `${block}\n\n`).join('');
}

// =============================================================================
// TOOL DEFINITIONS
// =============================================================================

interface Tool {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  handler: (args: unknown) => Promise<{
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
    // Machine-readable mirror of the result, attached only for MCP-App clients
    // so the inline UI can paint from structured data instead of re-parsing text.
    structuredContent?: Record<string, unknown>;
  }>;
}

/**
 * Async getter that returns a ready-to-use client (login completed)
 */
export type GetReadyClientFn = () => Promise<IGoodEggsClient>;

/**
 * Options for tool registration.
 */
export interface RegisterToolsOptions {
  /**
   * The client advertised the `io.modelcontextprotocol/ui` extension, so this
   * connection gets the MCP-App surface: the `ui://good-eggs/search-results`
   * resource, the `_meta` binding on `search_for_grocery`, and structured
   * result data. When false (the default), every response is byte-identical to
   * the plain, pre-App tool surface.
   */
  appUi?: boolean;
}

export function createRegisterTools(
  clientFactory: ClientFactory,
  getReadyClient?: GetReadyClientFn,
  options: RegisterToolsOptions = {}
) {
  const appUi = options.appUi === true;
  // Create a single client instance that persists across calls
  let client: IGoodEggsClient | null = null;
  let isInitialized = false;

  // If getReadyClient is provided (background login mode), use it
  // Otherwise fall back to lazy initialization (legacy behavior)
  const getClient = async (): Promise<IGoodEggsClient> => {
    if (getReadyClient) {
      // Use the provided getter that handles background login
      return getReadyClient();
    }

    // Legacy behavior: lazy initialization
    if (!client) {
      client = clientFactory();
    }
    if (!isInitialized) {
      await client.initialize();
      isInitialized = true;
    }
    return client;
  };

  const tools: Tool[] = [
    {
      name: 'search_for_grocery',
      description: SEARCH_GROCERY_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {
          query: {
            type: 'string',
            description: 'Search query for groceries (e.g., "organic apples", "milk", "bread")',
          },
        },
        required: ['query'],
      },
      handler: async (args: unknown) => {
        try {
          const validated = SearchGrocerySchema.parse(args);
          const goodEggsClient = await getClient();
          const results = await goodEggsClient.searchGroceries(validated.query);

          if (results.length === 0) {
            return {
              content: [
                {
                  type: 'text',
                  text: `No groceries found for "${validated.query}". Try a different search term.`,
                },
              ],
              // MCP-App clients get the structured mirror even when empty, so the
              // inline grid can render its "no products" state.
              ...(appUi ? { structuredContent: { query: validated.query, products: [] } } : {}),
            };
          }

          const formattedResults = results
            .map(
              (item, i) =>
                `${i + 1}. **${item.name}**${item.isFavorite ? ' ❤️' : ''}\n   Brand: ${item.brand || 'N/A'}\n   Price: ${item.price || 'N/A'}${item.discount ? `\n   Discount: ${item.discount}` : ''}${item.isFavorite !== undefined ? `\n   Favorite: ${item.isFavorite ? 'Yes' : 'No'}` : ''}\n   URL: ${item.url}`
            )
            .join('\n\n');

          return {
            content: [
              {
                type: 'text',
                text: `Found ${results.length} groceries for "${validated.query}":\n\n${formattedResults}`,
              },
            ],
            // The text block above is unchanged for every client. For MCP-App
            // clients we ADD a structured mirror the inline UI paints from — the
            // richer product fields (imageUrl, discount, favorite) that the text
            // summary flattens away.
            ...(appUi ? { structuredContent: { query: validated.query, products: results } } : {}),
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: `Error searching for groceries: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'get_favorites',
      description: GET_FAVORITES_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {},
      },
      handler: async () => {
        try {
          const goodEggsClient = await getClient();
          const results = await goodEggsClient.getFavorites();

          if (results.length === 0) {
            return {
              content: [
                {
                  type: 'text',
                  text: 'No favorite items found. Add items to your favorites on Good Eggs to see them here.',
                },
              ],
            };
          }

          const formattedResults = results
            .map(
              (item, i) =>
                `${i + 1}. **${item.name}**\n   Brand: ${item.brand || 'N/A'}\n   Price: ${item.price || 'N/A'}\n   URL: ${item.url}`
            )
            .join('\n\n');

          return {
            content: [
              {
                type: 'text',
                text: `Found ${results.length} favorite items:\n\n${formattedResults}`,
              },
            ],
          };
        } catch (error) {
          // Same rule as the cart: the favorites could not be READ, and an
          // unreadable list is "unknown", never "none". A caller that reads this
          // as an empty favorites list would act on a fact nobody established.
          return {
            content: [
              {
                type: 'text',
                text:
                  `Error getting favorites: ${error instanceof Error ? error.message : String(error)}\n\n` +
                  `Your favorites are UNKNOWN, not empty. Do not conclude anything about what ` +
                  `is or is not favorited from this result.`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'get_grocery_details',
      description: GET_GROCERY_DETAILS_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {
          grocery_url: {
            type: 'string',
            description: 'The Good Eggs URL of the grocery item to get details for',
          },
        },
        required: ['grocery_url'],
      },
      handler: async (args: unknown) => {
        try {
          const validated = GetGroceryDetailsSchema.parse(args);
          const goodEggsClient = await getClient();
          const details = await goodEggsClient.getGroceryDetails(validated.grocery_url);

          const lines = [
            `**${details.name}**`,
            `Brand: ${details.brand || 'N/A'}`,
            `Price: ${details.price || 'N/A'}`,
          ];

          if (details.unit) {
            lines.push(`Unit: ${details.unit}`);
          }
          if (details.originalPrice) {
            lines.push(`Original Price: ${details.originalPrice}`);
          }
          if (details.discount) {
            lines.push(`Discount: ${details.discount}`);
          }
          if (details.deliveryDay && details.availableOnDeliveryDay !== undefined) {
            lines.push(
              details.availableOnDeliveryDay
                ? `Your delivery day (${details.deliveryDay}): available.`
                : `Your delivery day (${details.deliveryDay}): ` +
                    `${(details.deliveryDayStatus ?? 'not available').toUpperCase()}. ` +
                    `add_to_cart cannot add it for this day.` +
                    (details.nextAvailableDay
                      ? ` Next available: ${details.nextAvailableDay}.`
                      : ' No later listed day has it either.')
            );
          } else {
            lines.push(
              `Availability for your delivery day: UNKNOWN (the page did not say). ` +
                `add_to_cart will report what the basket shows.`
            );
          }
          if (details.availability && details.availability.length > 0) {
            lines.push(`Availability by day: ${details.availability.join(', ')}`);
          }
          if (details.description) {
            lines.push(`\nDescription: ${details.description}`);
          }
          if (details.productDetails) {
            lines.push(`\nProduct Details: ${details.productDetails}`);
          }
          lines.push(`\nURL: ${details.url}`);

          return {
            content: [
              {
                type: 'text',
                text: lines.join('\n'),
              },
            ],
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: `Error getting grocery details: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'get_grocery_nutrition',
      description: GET_GROCERY_NUTRITION_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {
          grocery_url: {
            type: 'string',
            description:
              'The Good Eggs product URL (from search results, favorites, the cart or a past order)',
          },
        },
        required: ['grocery_url'],
      },
      handler: async (args: unknown) => {
        try {
          const validated = GetGroceryNutritionSchema.parse(args);
          const goodEggsClient = await getClient();
          const nutrition = await goodEggsClient.getGroceryNutrition(validated.grocery_url);
          return {
            content: [{ type: 'text', text: JSON.stringify(nutrition, null, 2) }],
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text:
                  'Could not read this product, so its nutrition and images are UNKNOWN, ' +
                  `not absent: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'add_to_cart',
      description: ADD_TO_CART_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {
          grocery_url: {
            type: 'string',
            description: 'The Good Eggs URL of the grocery item to add to cart',
          },
          quantity: {
            type: 'number',
            description:
              'How many of this item the cart should hold (default: 1). Never lowers a quantity.',
          },
        },
        required: ['grocery_url'],
      },
      handler: async (args: unknown) => {
        try {
          const validated = AddToCartSchema.parse(args);
          const goodEggsClient = await getClient();
          const result = await goodEggsClient.addToCart(validated.grocery_url, validated.quantity);

          return {
            content: [
              {
                type: 'text',
                // An unverified result is not a failure — prefixing it with
                // "Failed to" is exactly the assertion the fix removed.
                text:
                  result.success || result.verified === false
                    ? result.message
                    : `Failed to add to cart: ${result.message}`,
              },
            ],
            // An UNVERIFIED outcome is unknown, not failed, so it is not an error.
            isError: !result.success && result.verified !== false,
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: `Error adding to cart: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'search_for_freebie_groceries',
      description: SEARCH_FREEBIE_GROCERIES_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {},
      },
      handler: async () => {
        try {
          const goodEggsClient = await getClient();
          const results = await goodEggsClient.searchFreebieGroceries();

          if (results.length === 0) {
            // An empty sweep is a fact about what this check saw on two pages,
            // never about the store (FORK.md #10).
            return {
              content: [
                {
                  type: 'text',
                  text:
                    `This check found no $0.00 items on ${FREEBIE_PAGES}, the only two pages it looks at.\n\n` +
                    `This does NOT mean no free items are available. $0.00 promo samples can be ` +
                    `listed elsewhere and may only show up in search_for_grocery results — treat ` +
                    `any $0.00 item there as a freebie too.`,
                },
              ],
            };
          }

          const formattedResults = results
            .map(
              (item, i) =>
                `${i + 1}. **${item.name}**\n   Brand: ${item.brand || 'N/A'}\n   Price: ${item.price || 'N/A'}\n   Discount: ${item.discount || 'N/A'}\n   URL: ${item.url}`
            )
            .join('\n\n');

          return {
            content: [
              {
                type: 'text',
                text:
                  `Found ${results.length} $0.00 item${results.length === 1 ? '' : 's'} on ${FREEBIE_PAGES}:\n\n` +
                  `${formattedResults}\n\n` +
                  `Only those two pages were checked; other $0.00 items may be listed elsewhere — ` +
                  `treat any $0.00 item in a search_for_grocery result as a freebie too.`,
              },
            ],
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text:
                  `Error checking ${FREEBIE_PAGES} for $0.00 items: ${error instanceof Error ? error.message : String(error)}\n\n` +
                  `Whether any free items are available is UNKNOWN. Do not read this as there being none.`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'get_list_of_past_order_dates',
      description: GET_PAST_ORDER_DATES_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {},
      },
      handler: async () => {
        try {
          const goodEggsClient = await getClient();
          const orders = await goodEggsClient.getPastOrderDates();

          if (orders.length === 0) {
            return {
              content: [
                {
                  type: 'text',
                  text: 'No past orders found.',
                },
              ],
            };
          }

          const formattedResults = orders
            .map((order, i) => {
              const heading = order.isoDate
                ? `${order.date}** (${order.isoDate})`
                : `${order.date}**`;
              const parts = [`${i + 1}. **${heading}`];
              if (order.deliveryStatus) parts.push(`   Status: ${order.deliveryStatus}`);
              if (order.total) parts.push(`   Total: ${order.total}`);
              if (order.itemCount !== undefined) parts.push(`   Items: ${order.itemCount}`);
              return parts.join('\n');
            })
            .join('\n\n');

          return {
            content: [
              {
                type: 'text',
                text: `Found ${orders.length} past orders:\n\n${formattedResults}`,
              },
            ],
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: `Error getting past order dates: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'get_past_order_groceries',
      description: GET_PAST_ORDER_GROCERIES_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {
          past_order_date: {
            type: 'string',
            description:
              'The delivery date of the past order, e.g. "2026-09-21", "9/21" or "Monday, September 21st"',
          },
        },
        required: ['past_order_date'],
      },
      handler: async (args: unknown) => {
        try {
          const validated = GetPastOrderGroceriesSchema.parse(args);
          const goodEggsClient = await getClient();
          const results = await goodEggsClient.getPastOrderGroceries(validated.past_order_date);

          if (results.length === 0) {
            return {
              content: [
                {
                  type: 'text',
                  text: `The order delivered on ${validated.past_order_date} has no line items.`,
                },
              ],
            };
          }

          const formattedResults = results
            .map(
              (item, i) =>
                `${i + 1}. **${item.name}**\n   Brand: ${item.brand || 'N/A'}\n   Quantity Ordered: ${item.quantityOrdered || 1}\n   Unit: ${item.quantity || 'N/A'}\n   Price: ${item.price || 'N/A'}\n   URL: ${item.url}`
            )
            .join('\n\n');

          return {
            content: [
              {
                type: 'text',
                text: `Found ${results.length} items from order on ${validated.past_order_date}:\n\n${formattedResults}`,
              },
            ],
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: `Error getting past order groceries: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'add_favorite',
      description: ADD_FAVORITE_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {
          grocery_url: {
            type: 'string',
            description: 'The Good Eggs URL of the grocery item to add to favorites',
          },
        },
        required: ['grocery_url'],
      },
      handler: async (args: unknown) => {
        try {
          const validated = AddFavoriteSchema.parse(args);
          const goodEggsClient = await getClient();
          const result = await goodEggsClient.addFavorite(validated.grocery_url);

          return {
            content: [
              {
                type: 'text',
                text: result.success
                  ? result.message
                  : `Failed to add to favorites: ${result.message}`,
              },
            ],
            isError: !result.success,
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: `Error adding to favorites: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'remove_favorite',
      description: REMOVE_FAVORITE_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {
          grocery_url: {
            type: 'string',
            description: 'The Good Eggs URL of the grocery item to remove from favorites',
          },
        },
        required: ['grocery_url'],
      },
      handler: async (args: unknown) => {
        try {
          const validated = RemoveFavoriteSchema.parse(args);
          const goodEggsClient = await getClient();
          const result = await goodEggsClient.removeFavorite(validated.grocery_url);

          return {
            content: [
              {
                type: 'text',
                text: result.success
                  ? result.message
                  : `Failed to remove from favorites: ${result.message}`,
              },
            ],
            isError: !result.success,
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: `Error removing from favorites: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'remove_from_cart',
      description: REMOVE_FROM_CART_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {
          grocery_url: {
            type: 'string',
            description: 'The Good Eggs URL of the grocery item to remove from cart',
          },
        },
        required: ['grocery_url'],
      },
      handler: async (args: unknown) => {
        try {
          const validated = RemoveFromCartSchema.parse(args);
          const goodEggsClient = await getClient();
          const result = await goodEggsClient.removeFromCart(validated.grocery_url);

          return {
            content: [
              {
                type: 'text',
                text:
                  result.success || result.verified === false
                    ? result.message
                    : `Failed to remove from cart: ${result.message}`,
              },
            ],
            // An UNVERIFIED outcome is unknown, not failed, so it is not an error.
            isError: !result.success && result.verified !== false,
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: `Error removing from cart: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: 'get_cart',
      description: GET_CART_DESCRIPTION,
      inputSchema: {
        type: 'object' as const,
        properties: {},
      },
      handler: async () => {
        try {
          const goodEggsClient = await getClient();
          const basket = await goodEggsClient.getBasket();
          const results = basket.items;

          if (results.length === 0) {
            return {
              content: [
                {
                  type: 'text',
                  text: 'Your cart is empty. Add items to your cart on Good Eggs to see them here.',
                },
              ],
            };
          }

          const formattedResults = results
            .map(
              (item, i) =>
                // "Line subtotal", not "Price": every other tool's `Price:` is a
                // per-unit price, and a 2 x $5.99 line rendered as `Price: $11.98`
                // is read back as a unit price.
                `${i + 1}. **${item.name}**\n   Brand: ${item.brand || 'N/A'}\n   Quantity: ${item.quantity}\n   Unit: ${item.unit || 'N/A'}\n   Line subtotal: ${lineSubtotal(item)}\n   ${lineAvailability(item)}\n   URL: ${item.url}`
            )
            .join('\n\n');

          // Calculate total items
          const totalItems = results.reduce((sum, item) => sum + item.quantity, 0);
          const subtotal = formatCents(basket.subtotalCents);

          return {
            content: [
              {
                type: 'text',
                text:
                  `Your cart has ${results.length} product${results.length === 1 ? '' : 's'} ` +
                  `(${totalItems} total item${totalItems === 1 ? '' : 's'})` +
                  `${subtotal ? `, subtotal ${subtotal}` : ''}:\n\n` +
                  `${cartWarnings(results)}${formattedResults}`,
              },
            ],
          };
        } catch (error) {
          // The basket could not be READ. Say that, and say what it does not
          // mean: an error here is "unknown", never "empty". Answering an
          // unreadable basket with "your cart is empty" is what led an agent to
          // tell a user he had removed items he had not touched.
          return {
            content: [
              {
                type: 'text',
                text:
                  `Error getting cart: ${error instanceof Error ? error.message : String(error)}\n\n` +
                  `The cart contents are UNKNOWN, not empty. Do not conclude anything about ` +
                  `what is or is not in the cart from this result.`,
              },
            ],
            isError: true,
          };
        }
      },
    },
  ];

  return (server: Server) => {
    // List available tools. For MCP-App clients, the search tool carries a
    // `_meta` pointer that binds it to the `ui://good-eggs/search-results`
    // resource; for everyone else the listing is byte-identical to before.
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(appUi && tool.name === SEARCH_APP_TOOL
            ? { _meta: searchAppToolMeta() }
            : {}),
        })),
      };
    });

    // Handle tool calls
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      const tool = tools.find((t) => t.name === name);
      if (!tool) {
        throw new Error(`Unknown tool: ${name}`);
      }

      return await tool.handler(args);
    });

    // --- MCP App: the ui:// resource, gated on the UI extension --------------
    // Registered ONLY when the client advertised `io.modelcontextprotocol/ui`.
    // A plain client never sees these handlers fire and never learns the
    // resource exists — so its surface is unchanged.
    if (appUi) {
      server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: [
          {
            uri: SEARCH_APP_URI,
            name: SEARCH_APP_NAME,
            title: 'Good Eggs — Search results',
            description:
              'Interactive product grid for Good Eggs search results: images, prices, favorites, and add-to-cart.',
            mimeType: SEARCH_APP_MIME,
          },
        ],
      }));

      server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
        if (request.params.uri !== SEARCH_APP_URI) {
          throw new Error(`Unknown resource: ${request.params.uri}`);
        }
        return {
          contents: [
            {
              uri: SEARCH_APP_URI,
              mimeType: SEARCH_APP_MIME,
              text: renderSearchAppHtml(),
            },
          ],
        };
      });
    }
  };
}
