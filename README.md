# ClaudeMeter

A starter Chrome extension that puts a live token bar under the claude.ai chat box, reads your session usage, and hands the whole conversation off to ChatGPT, Gemini, or Grok in one click.

This is a learning scaffold, not a finished product. The selectors and the usage API shape will drift as claude.ai changes, so expect to tune them.

## Install (developer mode)

1. Open `chrome://extensions`
2. Turn on Developer mode (top right)
3. Click "Load unpacked" and select this folder
4. Open claude.ai and start a chat

## How the pieces fit

The whole thing works because a Chrome extension can run code inside a page and watch what that page does. Nothing here calls Claude with your credentials. It only observes traffic the page already makes.

`interceptor.js` runs in the MAIN world, which means it shares the same JavaScript context as claude.ai itself. That is what lets it wrap the page's own `fetch` function. Whenever claude.ai fetches its usage endpoint or streams a response over SSE, our wrapper clones the response and reads it. Token counts come from summing the text deltas in the stream and dividing by four, the standard rough estimate.

`content.js` runs in the ISOLATED world, a separate sandbox that still sees the same DOM. It cannot touch the page's `fetch`, which is why the interceptor lives separately and ships data across with `postMessage`. This script draws the bar, keeps the running totals, and scrapes the conversation when you hit hand off.

`background.js` is the service worker. When you pick a target it opens that tab and stashes the scraped text keyed to the new tab id.

`paste.js` runs on ChatGPT, Gemini, and Grok. On load it asks the worker for any text waiting for its tab and drops it into the input box. React controlled inputs ignore a plain value assignment, so it uses the native setter trick plus a synthetic input event.

## Things you will need to tune

- The usage JSON shape in `parseUsage` is a guess. Open DevTools, watch the network tab on claude.ai, find the real usage call, and map the fields.
- The conversation selectors in `scrapeConversation` will change. Inspect the message elements and update them.
- The input selectors in `paste.js` change whenever the target sites reskin.

## Where to learn the real internals

The token interception approach is open source in lugia19's Claude-Usage-Extension on GitHub (MIT). Read that for the production-grade version of the counting engine.
