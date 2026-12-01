# Gozy Business
Two repos, same code:
| Repo | Server | Address |
|---|---|---|
| gozy-business-test | TEST | business-api-test.gozy.ai |
| gozy-business | LIVE | business-api.gozy.ai |

Build in **gozy-business-test** (folder Desktop/Gozy-Business-Test) → push → test server updates → check on the test WhatsApp number.
Go live (AK only):  `bash ~/Downloads/gozy_business_setup.sh golive`  → copies the tested code into gozy-business → live server updates.

| Folder | What | Deploy |
|---|---|---|
| apps/api | Server (WhatsApp AI, booking, drivers) | automatic on push to main |
| apps/web | Website | by hand (Netlify) |
| command-center/ | Command Center (Vite) | by hand |
| driver-app/ | Driver app (Expo) | by hand (EAS build) |

Never put keys or passwords in this repo (.env files are ignored).
