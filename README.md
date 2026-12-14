# Garda Patrol Planner (NCI 9BDAIB final project)

A decision-support page for a National Garda Operations Lead: how to share tonight's extra patrol hours across six Irish city units. It is a student project, not an official An Garda Síochána tool.

- **Page:** `index.html`, `app.js` (policy engine: code computes), `ui.js`
- **Stored summary:** `data/summary.json`, computed once from CSO CJQ06 (218,960 rows)
- **Bus route lookup:** `data/nta_route_city.json`, computed once from NTA static GTFS
- **Server-side proxy:** `apps_script/Code.gs`, a Google Apps Script web app. It holds the keys in Script Properties; **no key is in this repository**.
- **Sources:**
  - CSO (CC BY 4.0)
  - Met Éireann (CC BY 4.0)
  - sunrise-sunset.org
  - National Transport Authority GTFS-Realtime

AI can make mistakes; a person makes the final decision.
