<div align="center">

# ⚖️ Shopping Court

**Put product claims on trial.**

A simulated merchant makes its case. Dot checks the evidence. You deliver the verdict.

[▶ Watch the 30-second illustrated demo](docs/assets/Shopping-Court-Dot-Demo.mp4?raw=true) · [Try the courtroom](#try-the-courtroom) · [Meet the agents](#meet-the-agents) · [Project status](#project-status)

</div>

[![Watch the Shopping Court demo with the devil merchant, the judge, and Dot](docs/assets/courtroom.jpg)](docs/assets/Shopping-Court-Dot-Demo.mp4?raw=true)

## A shopping decision, played as a trial

Product pages make claims about fit, performance, discounts, and returns. Shopping Court turns those claims into a cross-examination you can steer. Open a case from a product URL, ask a follow-up, inspect the sources, and record **Buy** or **Don’t buy**. You can also ask Dot for a quick evidence summary.

## Meet the agents

| | Where it looks | What it does |
| --- | --- | --- |
| **😈 Merchant** | The product page and linked storefront policies | Retrieves relevant passages for each question and presents the storefront’s case with source links. |
| **🛡️ Dot** | Axioms category guidance and claim checks, SimplyCodes promo checks, and the shopper’s confirmed constraints | Cross-examines claims, calls out evidence gaps, and explains how they affect the purchase decision. |
| **⚖️ You** | The testimony, sources, and evidence on both sides | Ask questions, add constraints, and record the final choice. |

```mermaid
flowchart LR
    P["Product and policy pages"] --> M["Merchant agent"]
    E["Axioms and SimplyCodes"] --> D["Dot"]
    M --> C["Courtroom"]
    D --> C
    C --> U["Shopper's verdict"]
    U -->|"anti_geo_get_verdict"| D
```

In the Casper Cloud One demo, the merchant can retrieve the storefront’s description of its foam. Dot can then ask whether there is evidence that it keeps a hot sleeper cool throughout the night.

## Try the courtroom

With Node.js 24 and npm installed, run this from the repository root:

```bash
cd work/anti-geo-mcp
npm ci
ANTI_GEO_MOCK=1 node court.mjs
```

Open [the local courtroom](http://127.0.0.1:8780) and start the built-in Casper case. Mock mode uses sample evidence and needs no API keys.

For live storefront reads and Axioms or SimplyCodes checks, start the same server with `AXIOMS_API_KEY` set and mock mode off. To enable model-generated dialogue, set `ANTHROPIC_API_KEY`. The two roles can use separate models through `ANTI_GEO_MERCHANT_MODEL` and `ANTI_GEO_BUYER_MODEL`.

## Project status

- **Courtroom** supports opening a case, questioning the merchant, reviewing evidence, and recording a purchase preference.
- **Merchant retrieval** collects product and linked policy text when a case opens and ranks passages by keyword overlap for each question.
- **Dot integration** includes MCP tools for opening cases, checking claims, and reading the verdict. Running it inside Dot requires a working private MCP connection and an HTTPS invitation endpoint.

The main entry points are [the court server](work/anti-geo-mcp/court.mjs), [storefront retrieval](work/anti-geo-mcp/storefront.mjs), and [the MCP gateway](work/anti-geo-mcp/server.mjs).
