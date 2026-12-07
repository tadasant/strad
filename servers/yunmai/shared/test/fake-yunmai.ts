/**
 * A fake Yunmai cloud, answering in the shapes the YUNMAI app reads and the
 * live API was seen to send. The three answers read off the live hosts (with
 * no account) are reproduced word for word:
 *
 *   prelogin.json                → {"result":{"msg":"Success!","code":0,…},"data":{"pubKey":"…"}}
 *   login.d, unknown account     → {"result":{"msg":"The account or password  is incorrect.","code":107,…},"data":{}}
 *   scale/list.json, bad token   → {"result":{"code":131,"msgcn":"呀！访问令牌无效!"}}
 *
 * The fake holds a real RSA key pair and DECRYPTS the password it is sent, so a
 * sign-in that encrypts wrongly fails here as it would there. A successful
 * sign-in's `data` is a JSON string, as the app's `HttpResponse<String>` reads it.
 */
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";

export interface FakeOptions {
  username: string;
  password: string;
  userId?: number;
  rows?: Record<string, unknown>[];
}

export interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  form: URLSearchParams | null;
}

export function fakeYunmai(opts: FakeOptions) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const pubKey = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const userId = opts.userId ?? 31415926;
  const state = {
    calls: [] as Call[],
    rows: opts.rows ?? [],
    logins: 0,
    refreshes: 0,
    /** Tokens Yunmai will accept. */
    validTokens: new Set<string>(),
    /** When false, a refresh is refused with 133. */
    refreshWorks: true,
    issued: 0,
  };
  const ok = (data: unknown) => ({ result: { msg: "Success!", code: 0, msgcn: "成功!" }, data });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const mint = () => {
    state.issued += 1;
    const t = `access-${state.issued}-zzzzzzzzzz`;
    state.validTokens.add(t);
    return t;
  };

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const form = init?.body instanceof URLSearchParams ? init.body : typeof init?.body === "string" ? new URLSearchParams(init.body) : null;
    state.calls.push({ method: init?.method ?? "GET", url, headers, form });
    const path = `${url.host}${url.pathname}`;

    if (path === "intaccount.iyunmai.com/api/android/user/prelogin.json") return json(ok({ pubKey }));

    if (path === "intaccount.iyunmai.com/api/android/user/login.d") {
      state.logins += 1;
      const user = Buffer.from(form?.get("userName") ?? "", "base64").toString();
      let password = "";
      try {
        password = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(form?.get("password") ?? "", "base64")).toString();
      } catch {
        /* undecryptable: wrong */
      }
      const loginType = user.includes("@") ? "2" : "1";
      if (user !== opts.username || password !== opts.password || form?.get("loginType") !== loginType) {
        return json({ result: { msg: "The account or password  is incorrect.", code: 107, msgcn: "喔唷！ 您输入的帐号或者密码错误." }, data: {} });
      }
      const userinfo = { userId, userName: opts.username, accessToken: mint(), refreshToken: `refresh-${state.logins}-yyyyyyyy`, randomKey: "rk", unit: 1 };
      return json(ok(JSON.stringify({ userinfo, isexistnode: "false" })));
    }

    if (path === "intaccount.iyunmai.com/api/android/auth/token.d") {
      state.refreshes += 1;
      if (!state.refreshWorks) return json({ result: { code: 133, msgcn: "刷新令牌无效" }, data: {} });
      return json(ok({ accessToken: mint() }));
    }

    if (path === "intdata.iyunmai.com/api/android/scale/list.json") {
      if (!state.validTokens.has(headers.accesstoken ?? "")) return json({ result: { code: 131, msgcn: "呀！访问令牌无效!" } });
      if (url.searchParams.get("userid") !== String(userId)) return json({ result: { code: 5, msgcn: "喔唷！ 参数错误。" } });
      const start = Number(url.searchParams.get("startTime") ?? 0);
      // The fake files rows by the instant the TEST says they were taken.
      const rows = state.rows.filter((r) => Number(r.__epoch ?? Infinity) >= start).map(({ __epoch, ...r }) => r);
      return json(ok(JSON.stringify({ rows })));
    }

    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  return { fetchImpl, state, userId, pubKey };
}
