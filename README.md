# ShopIQ

Laptop shopper with three run modes. Nothing is bought.

Live page: https://energidi.github.io/shopiq/

| Mode | Needs |
|---|---|
| Mock data | Nothing. |
| API key | Your Anthropic API key. The key stays in the tab. |
| CLI | The local helper, started inside the project folder: node shopiq-bridge.js |

## Autopilot tab

The Autopilot tab shows the unattended wake of the Lesson 8 project: health, runs, alerts traced to their source page, cost, and a scheduler simulator (Mock, $0).

- On this site, press Arm to play a recording of the real Mock for a test night (autopilot-demo.json, $0). Real runs, the kill switch and reset work only on the local page.
- It reads the wake's files through the local helper. Start the helper in the Lesson 8 folder: node shopiq-bridge.js. Then open http://127.0.0.1:8787/ and choose Autopilot.
- On this live page the tab can only read. Changes (kill switch, runs, reset) work only on the page the helper serves.
- The helper needs these files next to it: autopilot-bridge.js, autopilot-status.js, autopilot-mock.js, wake-compare.js.
