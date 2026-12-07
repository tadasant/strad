---
title: Yunmai
description: strad's own Yunmai server — one account's smart-scale weigh-ins and body composition, read-only, signed in the way the YUNMAI phone app signs in.
---

Read a Yunmai smart scale's weigh-ins from an agent: weight, body fat and the
rest of the body composition the scale measures, for one Yunmai account over a
date range. The server is strad's own, `servers/yunmai`, served at `/yunmai` in
strad's bundle image. It writes nothing.

Yunmai publishes no API. The YUNMAI app syncs every weigh-in to Yunmai's cloud,
and this server reads it back from there the way the app does: it signs in with
the account's own email address (or phone number) and password, then lists the
weigh-ins with the token the sign-in returns. Every endpoint, parameter and
field name was read out of the app itself (YUNMAI 3.10 for Android,
`com.yunmai.scaleen`). See [the wire](#the-wire), and
[limitations](/limitations/) #189 for what that costs.

The [diet tracker](/servers/diet-tracker/#the-scale) syncs these weigh-ins into
its body log, so `get_body`'s daily weights and weekly averages include them
with nothing to set up on a phone.

## Tools

| Tool             | What it reads                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| `list_weigh_ins` | The weigh-ins over `from`..`to` (default the last 14 days, at most 366), oldest first, with body composition |

Each reading carries `taken_at` (ISO 8601 with the offset), `date`, `time`,
`source`, `weight_kg`, `body_fat_pct`, `bmi`, `muscle_pct`,
`skeletal_muscle_pct`, `water_pct`, `protein_pct`, `bone_mass_kg`,
`visceral_fat` (a level), `bmr_kcal`, `body_age`, `device` and Yunmai's own
row id, `yunmai_id`.

**Nothing is invented.** Yunmai fills a metric it did not measure with `0`; this
server reports that as `null`, never as a measurement.

**Who produced it.** `source` is decided by the device the reading names, and
`source_basis` says how. A weight typed into the app is stamped with a
placeholder device — `YUNMAI-UNKOWN` (sic), MAC `00:00:00:00:00:10`, device
number `100000000000000` (`MainDataUtil#a` in the app) — and a weigh-in on a
scale carries that scale's name. Yunmai's `dataType` only decides what the
device does not: the app never sends it, the server sets it, and the server
marks a Wi-Fi scale's weigh-in `3` ("manually added") as well as a typed one.
So a reading naming a real scale is the scale's whatever its `dataType`. Its
body composition is used when `dataType` is `0` or `2`, never when it is `1`
(the app's own "no impedance"), and otherwise only if the row carries a body-fat
reading. The placeholder counts in either spelling of its name, with its MAC
written any way, or by its device number alone.

| `source`             | Means                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------- |
| `scale`              | a weigh-in on the scale, with its body composition                                            |
| `scale_no_impedance` | on the scale with no body-composition reading — shoes on, say, or a Wi-Fi scale's weight-only reading: the weight is real, every composition metric is `null` |
| `manual`             | typed into the app by hand                                                                    |
| `unknown`            | names no scale and carries a data type the app does not know; never treated as the scale's    |

`include_manual: false` leaves the typed-in ones out. The diet tracker's sync
asks for all of them and reports, by reason, the ones it does not file.

**Times.** Yunmai stores a weigh-in's time as the phone's wall clock with no
offset, and the app reads it back in the phone's zone. `YUNMAI_TZ` is that zone;
`taken_at` is the wall clock at that zone's offset, and `from` and `to` are dates
on that clock.

## Configuration

| Variable          | Required | Means                                                                       |
| ----------------- | -------- | --------------------------------------------------------------------------- |
| `YUNMAI_USERNAME` | yes      | the email address or phone number the YUNMAI app signs in with (an `@` means email) |
| `YUNMAI_PASSWORD` | yes      | that account's password                                                     |
| `YUNMAI_TZ`       | no       | the phone's IANA time zone; default `America/Los_Angeles`                   |

An account created with Google, Apple or Facebook has no password until one is
set in the app. Without both credentials the mount still lists its tool, and a
call says which variable is missing.

```yaml
- slug: yunmai
  kind: supplementary-image
  title: Yunmai
  description: The smart scale's weigh-ins and body composition, read-only.
  image: ghcr.io/tadasant/strad-bundle:latest
  bundle: bundle
  path: /yunmai
  entitlements: [admin]
  env:
    YUNMAI_USERNAME: "${YUNMAI_USERNAME}"
    YUNMAI_PASSWORD: "${YUNMAI_PASSWORD}"
    YUNMAI_TZ: America/Los_Angeles
  reachableFrom: [diet-tracker]
```

`reachableFrom` is the scale's half of the diet tracker's sync grant; the other
half is on `diet-tracker`. Staging has no slug for `/yunmai`: the one account is
the owner's.

## The wire

1. `GET intaccount.iyunmai.com/api/android/user/prelogin.json` returns
   `data.pubKey`, an RSA public key.
2. `POST …/user/login.d`, a form: `userName` base64, `password` encrypted under
   that key (RSA, PKCS#1 v1.5) and base64, `loginType` 2 for an email address or
   1 for a phone number, `regionId` 0, `versionCode` 3. The answer's
   `userinfo` holds `userId`, `accessToken` and `refreshToken`.
3. `GET intdata.iyunmai.com/api/android/scale/list.json?startTime=…&userid=…`
   with the token in an `accessToken` header lists every weigh-in from
   `startTime` (epoch seconds) on. The end of the range is filtered here.

Every request also carries what the app's interceptor adds: `userId`, `code`,
`lang` and `signVersion=3`. `code` is a timestamp — this minute's epoch
milliseconds divided by 100,000 and multiplied by 100 — not a secret. The app's
native request signature is attached only to requests it marks for signing, and
neither the sign-in nor the weight list is one.

A token is reused until Yunmai refuses it. On `result.code` 131 or 132 (an
invalid or expired token) the server refreshes it at `…/auth/token.d`; if the
refresh is refused (133), it signs in again, once. Concurrent calls share one
sign-in. A refused sign-in (`107`) is remembered for five minutes: a wrong
password is not tried again on every call.

A real sign-in and a real weigh-in list have run in production, against a Wi-Fi
scale. A token refresh and a reading with body composition have met only the
tests' fake.
