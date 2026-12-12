// 仅用于设计稿测量：本地假 Nacos（v1），给真实前端喂数据，不参与产品构建。
import { createServer } from "node:http";

const port = Number(process.argv[2] || 19848);
const envLabel = process.argv[3] || "Development";

const NS = [
  { namespace: "", namespaceShowName: "public", configCount: 4, quota: 200 },
  { namespace: "order", namespaceShowName: "order", configCount: 2, quota: 200 },
];

const YAML = `spring:
  application:
    name: order-service
  datasource:
    url: jdbc:mysql://10.12.8.40:3306/order?useSSL=false
    username: order_ro
    password: \${DB_PASSWORD}
    hikari:
      maximum-pool-size: 32
      connection-timeout: 3000
nacos:
  discovery:
    server-addr: 10.12.8.31:8848
    namespace: public
logging:
  level:
    root: INFO
    com.example.order: DEBUG
`;

const CONFIGS = [
  { dataId: "application.yaml", group: "RETEST-PROD", tenant: "", type: "yaml", content: YAML },
  { dataId: "application-prod.yaml", group: "RETEST-PROD", tenant: "", type: "yaml", content: "spring:\n  profiles: prod\nlogging:\n  level:\n    root: WARN\n" },
  { dataId: "gateway-routes.json", group: "RETEST-PROD", tenant: "", type: "json", content: '{\n  "routes": [\n    { "id": "order", "uri": "lb://order-service" }\n  ]\n}\n' },
  { dataId: "feature-flags.yaml", group: "RETEST-PROD", tenant: "", type: "yaml", content: "feature:\n  new-checkout: false\n  batch-size: 200\n" },
  { dataId: "order-service.yaml", group: "RETEST-PROD", tenant: "order", type: "yaml", content: "order:\n  timeout-ms: 3000\n" },
  { dataId: "billing.properties", group: "RETEST-PROD", tenant: "order", type: "properties", content: "billing.currency=CNY\nbilling.retry=3\n" },
];

const md5ish = (s) => Buffer.from(s).toString("base64").slice(0, 22);

const server = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const p = u.pathname.replace(/^\/nacos/, "");
  const q = u.searchParams;
  const json = (body) => {
    res.writeHead(200, { "content-type": "application/json;charset=UTF-8" });
    res.end(JSON.stringify(body));
  };
  if (p === "/v1/console/namespaces") return json({ code: 200, message: null, data: NS });
  if (p === "/v1/cs/history") {
    return json({
      totalCount: 3,
      pageNumber: 1,
      pagesAvailable: 1,
      pageItems: [
        { id: "31", dataId: q.get("dataId") || "application.yaml", group: q.get("group") || "RETEST-PROD", tenant: q.get("tenant") || "", opType: "U", lastModifiedTime: 1765286047000, srcUser: "nacos", srcIp: "10.12.8.9" },
        { id: "30", dataId: q.get("dataId") || "application.yaml", group: q.get("group") || "RETEST-PROD", tenant: q.get("tenant") || "", opType: "U", lastModifiedTime: 1765199647000, srcUser: "nacos", srcIp: "10.12.8.9" },
        { id: "29", dataId: q.get("dataId") || "application.yaml", group: q.get("group") || "RETEST-PROD", tenant: q.get("tenant") || "", opType: "I", lastModifiedTime: 1765113247000, srcUser: "nacos", srcIp: "10.12.8.9" },
      ],
    });
  }
  if (p === "/v1/cs/configs") {
    const dataId = q.get("dataId");
    const tenant = q.get("tenant") || "";
    const group = q.get("group") || "RETEST-PROD";
    const search = q.get("search");
    if (!search && dataId) {
      const hit = CONFIGS.find((c) => c.dataId === dataId && (c.group === group || !group));
      res.writeHead(200, { "content-type": "text/plain;charset=UTF-8" });
      return res.end(hit ? hit.content : "");
    }
    if (search === "accurate" && dataId) {
      const hit = CONFIGS.find((c) => c.dataId === dataId);
      const items = hit ? [{ id: hit.dataId, dataId: hit.dataId, group: hit.group, tenant: hit.tenant, content: hit.content, md5: md5ish(hit.content), type: hit.type, appName: "" }] : [];
      return json({ totalCount: items.length, pageNumber: 1, pagesAvailable: 1, pageItems: items });
    }
    const items = CONFIGS.map((c) => ({
      id: `${c.tenant}:${c.group}:${c.dataId}`,
      dataId: c.dataId,
      group: c.group,
      tenant: c.tenant,
      content: c.content,
      md5: md5ish(c.content),
      type: c.type,
      appName: envLabel,
    }));
    return json({ totalCount: items.length, pageNumber: 1, pagesAvailable: 1, pageItems: items });
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end(`no stub for ${p}`);
});

server.listen(port, "127.0.0.1", () => console.log(`fake nacos ${envLabel} on ${port}`));
