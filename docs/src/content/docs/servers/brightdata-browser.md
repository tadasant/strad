---
title: BrightData browser
description: strad's own interactive browser server. A remote browser at BrightData that stays open across tool calls, so an agent can click, type and submit.
---

Drive a website step by step from an agent: open a page, click, type, choose,
submit, look, close. The browser runs at BrightData and stays open between
calls. The server is strad's own, `servers/brightdata-browser`, served at
`/brightdata-browser` in strad's bundle image.

[strad fetch](/servers/strad-fetch/) reads one page and forgets it, and costs
less. Use this one when a site needs several steps on one page.

## What BrightData forbids

BrightData's [acceptable use policy](https://docs.brightdata.com/general/policy/acceptable-use-policy)
applies to everything done here, and strad does not enforce it. The policy
names, among others:

- **buying tickets automatically** ("ticket-bots")
- creating accounts, posting, or faking engagement
- raffles, lotteries, and gambling
- collecting data behind a login

BrightData can block the account for it, and `strad-fetch` runs on the same
account. `open_session`'s description says this to the agent.

BrightData enforces some of its rules itself. By default it refuses to type into
password fields, refuses pages a site's `robots.txt` disallows, and refuses
government sites. Lifting those takes its
[KYC review](https://docs.brightdata.com/products/scraping-browser/kyc-and-access),
and passwords need its compliance team's approval on top. Its documentation does
not say whether card fields are refused too.

## Tools

| Tool              | What it does                                                            |
| ----------------- | ----------------------------------------------------------------------- |
| `open_session`    | Opens a browser on a page and returns its `session_id` and the page     |
| `navigate`        | Goes to another address on the same site                                |
| `read_page`       | Reads the page as an outline, with a `ref` for each element             |
| `click`           | Clicks an element by `ref`, and returns the page afterwards             |
| `type_text`       | Types into a field by `ref`; can press Enter afterwards                 |
| `select_option`   | Chooses from a drop-down list                                           |
| `press_key`       | Presses one named key, such as `Escape` or `PageDown`                   |
| `take_screenshot` | Returns a picture of the screen, with the text fields covered           |
| `close_session`   | Ends the browser                                                        |

An element's `ref` (`e12`, or `f1e3` inside a frame) works across frames from
other sites, which is where payment forms usually are.

When the site opens a new tab, the session moves to it. When that tab closes, the
session goes back to the one before it. The result says so each time. A tab the
site did not open, such as the browser's own blank startup tab, is ignored.

If a tab closes while the agent is acting on it, the action may or may not have
gone through. The result says that, so the agent checks before doing it again.

Nothing asks before a click. A click can place an order, so the agent is told to
have the user's go-ahead first. A dialog the page opens is dismissed, and the
result says what it asked.

## Configuration

Create a **Browser API** zone in BrightData's control panel. The zone has its own
login, and that is what the browser endpoint accepts. Give this server either the
login or a way to ask for it:

| Variable                      | What it is                                                                   |
| ----------------------------- | ---------------------------------------------------------------------------- |
| `BRIGHTDATA_BROWSER_USERNAME` | The zone's username, `brd-customer-…-zone-…`, from its Overview tab          |
| `BRIGHTDATA_BROWSER_PASSWORD` | The zone's password                                                          |
| `BRIGHTDATA_API_KEY`          | An account API key. The server asks BrightData for the zone's login with it  |
| `BRIGHTDATA_BROWSER_ZONE`     | The zone's name, for use with the API key. Not a secret. Default `mcp_browser` |

The username and password win when both are set, and are the narrower credential:
they open browsers on one zone and do nothing else. The API key route needs a key
with permission to read zones, and is how BrightData's own MCP server signs in.

```yaml
- slug: brightdata-browser
  kind: supplementary-image
  image: ghcr.io/tadasant/strad-bundle:latest
  bundle: bundle
  path: /brightdata-browser
  entitlements: [admin]
  env:
    BRIGHTDATA_BROWSER_USERNAME: "${BRIGHTDATA_BROWSER_USERNAME}"
    BRIGHTDATA_BROWSER_PASSWORD: "${BRIGHTDATA_BROWSER_PASSWORD}"
```

The login is read on each `open_session`, so `paramsRefresh:` delivers a rotated
one with no restart. With nothing configured the tools still list, and
`open_session` fails naming the variable. On a bundle that also serves
`strad-fetch`, this mount finds that server's bare `BRIGHTDATA_API_KEY`.

## Where a session lives

strad forwards a tool's name and arguments and keeps no session of its own. The
open browser connection is held in the bundle process's memory, and the
`session_id` is what finds it again.

- **The id is the only key.** It is 192 random bits. No tool lists sessions, and a
  wrong id gets the same answer whether or not others are open. A caller holding
  the slug cannot reach another caller's browser without its id. Core does not
  tell the mount who is calling, so an id that is shared is a browser that is
  shared.
- **One instance.** A second replica would not have the sessions, so the renderer
  refuses `instanceCount` above 1 for a bundle that serves this path.
- **A deploy ends every session.** SIGTERM closes the browsers, and the next call
  says the session is over. A cart or a half-filled form is gone.

## Limits and cost

| Limit                    | strad             | BrightData |
| ------------------------ | ----------------- | ---------- |
| Without a call           | 5 minutes         | 5 minutes  |
| A session's whole life   | 55 minutes        | 60 minutes |
| One call                 | 75 seconds        | not stated |
| Sites per session        | not enforced      | one        |
| Sessions open at once    | 5, for the slug   | not stated |

BrightData's limits are from its
[error codes page](https://docs.brightdata.com/products/scraping-browser/error-codes).
They also end a browser that strad did not live to close. A call that runs past
its limit ends the session. If the caller stops waiting for
`open_session`, the browser is closed.

BrightData [bills by data](https://brightdata.com/pricing/scraping-browser), with
no charge for time. A zone can carry a usage limit, under its Advanced settings.
Set one: strad has no budget of its own here.

## What was typed

An agent can type a payment card into a page, so typed text is treated as a
secret on strad's side:

- **strad writes it down nowhere.** This server writes no logs. Core and the
  bundle host record a call's argument count and size, never the arguments
  ([telemetry](/operate/telemetry/)), and the console's playground does not keep
  them. Sessions are never saved.
- **It is not repeated back.** `type_text` returns a character count and whether
  the field now holds the text. Its errors never quote it.
- **A field's value is hidden on its own line** of the page outline, whoever
  filled it in.
- **A number typed in this session is hidden** where the page repeats it as text: in
  names, text, titles, addresses, and dialogs, where it reads `[hidden]`. It needs at
  least three digits, and digits typed a box at a time are joined up. Words are left
  alone, or a search would hide its own results. The cost is that typing a quantity
  of `100` also hides a `100` elsewhere, though not one inside `$1.00` or `1,100`. By
  the same rule a typed `1228` shown as `12.28` or `12:28` stays visible.
- **Card numbers are hidden**, typed here or not: digits with a card network's
  prefix, length, and checksum, however they are spaced. An occasional long number
  that is no card fits too, and is hidden.
- **Screenshots cover** the text fields and those same numbers. If they moved while
  the picture was taken, it is taken again, and then refused. Screenshots are
  returned in the result and stored nowhere.

This lowers the odds of a card reaching a transcript and does not rule it out. A
page decides how it shows a number, and one it splits between elements or lines, or
draws as an image, as CSS content, or in a closed shadow root, is not recognised.

Two more places are outside it. The agent's own transcript holds the arguments it
sent. BrightData runs the browser and sees what is typed in it.

There is no live view for a person to take over the browser. BrightData offers an
inspection link, and this server does not hand it out: the link is a key to the
session.

## Tested against

A real Chromium behind a stand-in for BrightData's endpoint. No session at
BrightData has been opened with it. See [limitations](/limitations/) #209.
