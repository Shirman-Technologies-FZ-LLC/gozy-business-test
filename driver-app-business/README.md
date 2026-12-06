# Gozy Business Driver (app)

Business-only driver app. Talks only to the Gozy Business server (no database keys inside).
TEST server: https://business-api-test.gozy.ai (set in `app.json` → `extra.apiUrl`, or `EXPO_PUBLIC_API_URL`).

## Run on a phone (development)
```
cd driver-app-business
npm install
npx expo run:android        # or: npx expo start  (Expo Go cannot do background GPS)
```
## Build an APK for testing
```
npx eas build -p android --profile preview
```

## How a driver works
1. Log in: phone number → 6-digit code (WhatsApp; on TEST the code shows on screen).
2. Start shift: scan the QR code inside the car (or type the code). Command Center → Cars shows each car's QR.
3. Trips appear on Home. Open one → one big button for the next step:
   Got it → I'm on my way → Arrived at pickup → Start trip → (stops) → Complete trip.
   No-show only after the free waiting (20 min, airport 40 min).
4. GPS is sent every ~10 s on shift, and in the background during a trip (tracking page + trip km).
