# yunmai

strad's own Yunmai server: one account's smart-scale weigh-ins and body
composition, read-only, served at `/yunmai` in the strad bundle image. The docs
page is `docs/src/content/docs/servers/yunmai.md`; what it costs is `HACKS.md`
#189.

Yunmai publishes no API. Everything in `shared/src/client.ts` and
`shared/src/readings.ts` was read out of the YUNMAI Android app, 3.10
(`com.yunmai.scaleen`), decompiled with jadx:

| What                                   | Where in the app                                                        |
| -------------------------------------- | ----------------------------------------------------------------------- |
| sign-in endpoints and form fields      | `com.yunmai.scaleen.logic.httpmanager.account.UserHttpService`          |
| password RSA/ECB/PKCS1 under `pubKey`  | `…httpmanager.account.l#T`, `…logic.account.d#b`                        |
| `loginType` 1 phone, 2 email           | `com.yunmai.scaleen.common.EnumRegisterType`                            |
| `userinfo` fields                      | `com.yunmai.scaleen.common.x#b`                                         |
| `code`, `signVersion`, `accessToken`, token refresh, 131/132/133 | `com.yunmai.scale.common.m` (the `TokenInterceptor`) |
| which requests are natively signed     | the `Issign` / `IssignV1` headers on each Retrofit interface            |
| `scale/list.json` and its parameters   | `com.yunmai.scaleen.logic.http.weight.WeightHttpService`, `WeightHttpModel#r` |
| row fields                             | `com.yunmai.scaleen.common.x#d`                                         |
| `dataType` meanings                    | `com.yunmai.scaleen.common.EnumDataSource`                              |
| the placeholder device on a hand entry | `ui/dialog/u.java#a0` → `com.yunmai.scaleen.common.y#a` (`MainDataUtil`)  |
| no upload body carries `dataType`      | `com.yunmai.scaleen.logic.bean.WeightBatchVo`, `WeightHttpModel#p`      |
| `createTime` format                    | `EnumDateFormatter.DATE_TIME_STR`, `yyyy-MM-dd HH:mm:ss`                 |

`npm ci && npm test` runs the suite against `shared/test/fake-yunmai.ts`.
