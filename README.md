# Gozy Business
| Folder | What | Deploy |
|---|---|---|
| apps/api | Server (WhatsApp AI, booking, drivers) | automatic: branch `test` → Business TEST server, `main` → Business LIVE server |
| apps/web | Website | by hand (Netlify) |
| command-center/ | Command Center (Vite) | by hand |
| driver-app/ | Driver app (Expo) | by hand (EAS build) |
| packages/db | Database schema notes | — |

Work on your own branch → merge into `test` → check on the test WhatsApp number → merge `test` into `main` to go live.
Never put keys or passwords in this repo (.env files are ignored).
