# pubcount data

The list of pubs used by the pubcount app: Bristol, plus the South Gloucestershire parishes next to it.

The app downloads [`pubs.json`](pubs.json) when it opens. Your visits and ratings stay on your phone and are never sent here.

## How it stays up to date

Every Monday a GitHub Action runs [`scripts/update.mjs`](scripts/update.mjs). It checks OpenStreetMap and:

- **New pubs** are added and given an area.
- **Pubs that disappear from the map** are marked closed after being missing for **two weeks in a row**. Pubs tagged as disused on the map are closed straight away.
- **Re-mapped pubs** (same name, same place, new map id) keep their id, so visits saved in the app still match them.
- **Closed pubs are never deleted**, so your visits to them are kept.
- **If lots of pubs vanish at once**, nothing is saved and the run fails, because that usually means broken map data.

Each change is listed in [`CHANGELOG.md`](CHANGELOG.md). You can also run it by hand from the **Actions** tab ("Weekly pub update" → "Run workflow").

## Fixing something by hand

The map can lag behind real life. To fix a pub, edit [`overrides.json`](overrides.json) on GitHub. For example, to mark a pub as closed:

```json
"osm-node-123456": { "status": "closed" }
```

Overrides always win over the map. You can also set `"name"` or `"area"`.

## Files

| File | What it is |
|---|---|
| `pubs.json` | The pub list the app reads |
| `overrides.json` | Manual fixes |
| `data/area-rules.json` | How new pubs get their area |
| `data/places.json` | Neighbourhood and village locations, used to pick areas |
| `CHANGELOG.md` | What changed each week |

## Licence

Pub data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, available under the Open Database Licence (ODbL). See [LICENSE](LICENSE). Pubs added by hand take their location and address from OpenStreetMap, or from the ONS postcode centre where a pub isn't on OpenStreetMap yet.
