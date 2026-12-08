import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localRequire = Module.createRequire(import.meta.url);
const fallbackPkg = path.resolve(__dirname, "../PavtiBook/website/package.json");
const require = fs.existsSync(path.join(__dirname, "node_modules"))
  ? localRequire
  : fs.existsSync(fallbackPkg)
    ? Module.createRequire(fallbackPkg)
    : localRequire;

const ts = require("typescript");
const React = require("react");
const ReactDOMServer = require("react-dom/server");

function loadTsModule(relPath, mocks) {
  const fullPath = path.resolve(__dirname, relPath);
  const source = fs.readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });

  const mod = { exports: {} };
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request in mocks) return mocks[request];
    if (request === "react") return React;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    const fn = new Function(
      "exports",
      "require",
      "module",
      "__filename",
      "__dirname",
      outputText,
    );
    fn(mod.exports, require, mod, fullPath, path.dirname(fullPath));
    return mod.exports;
  } finally {
    Module._load = origLoad;
  }
}

function makeMockFirestore({ templates = [], orgExists = true } = {}) {
  const writes = [];
  let seq = 1;

  function queryCollection(name) {
    const filters = [];
    return {
      where(field, _op, value) {
        filters.push({ field, value });
        return this;
      },
      limit() {
        return this;
      },
      async get() {
        if (name !== "templates") {
          return { empty: true, docs: [] };
        }
        const matched = templates.filter((doc) =>
          filters.every((f) => doc[f.field] === f.value),
        );
        return {
          empty: matched.length === 0,
          docs: matched.map((d, idx) => ({ id: d.id || `tpl_${idx}`, data: () => d })),
        };
      },
    };
  }

  return {
    writes,
    collection(name) {
      return {
        ...queryCollection(name),
        doc(id) {
          const docId = id || `${name}_doc_${seq++}`;
          return { id: docId, collectionName: name, docPath: `${name}/${docId}` };
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        async get(ref) {
          if (ref.collectionName === "organizations") {
            return {
              exists: orgExists,
              data: () => ({ name: "Test Mandal", templateId: "tpl_1" }),
            };
          }
          if (ref.collectionName === "subscriptions") {
            return {
              exists: true,
              data: () => ({ plan: "premium", status: "active", receiptsUsed: 5 }),
            };
          }
          if (ref.collectionName === "smart_donation_qr_interest") {
            return {
              exists: true,
              data: () => ({ status: "activated" }),
            };
          }
          return { exists: false, data: () => ({}) };
        },
        set(ref, data, options) {
          writes.push({ op: "set", ref, data, options });
        },
      };
      return fn(tx);
    },
  };
}

function loadDonationRoute(mockDb) {
  return loadTsModule("src/app/api/donation/route.ts", {
    "@/lib/firebase": { db: mockDb },
    "next/server": {
      NextResponse: {
        json(body, init = {}) {
          return { status: init.status || 200, body };
        },
      },
    },
  });
}

test("POST /api/donation snapshots en, hi, mr from templates (organizationId & organization_id fallback) and defaults missing/invalid to mr", async () => {
  const cases = [
    {
      name: "English customization (organizationId)",
      templates: [{ organizationId: "org_1", is_default: true, language_code: "en" }],
      expected: "en",
    },
    {
      name: "Hindi customization (organizationId)",
      templates: [{ organizationId: "org_1", isDefault: true, languageCode: "hi" }],
      expected: "hi",
    },
    {
      name: "Marathi customization (organizationId)",
      templates: [{ organizationId: "org_1", is_default: true, language_code: "mr" }],
      expected: "mr",
    },
    {
      name: "English customization via organization_id fallback",
      templates: [{ organization_id: "org_1", is_default: true, language_code: "en" }],
      expected: "en",
    },
    {
      name: "Hindi customization via organization_id fallback",
      templates: [{ organization_id: "org_1", is_default: true, language_code: "hi" }],
      expected: "hi",
    },
    {
      name: "Missing template doc defaults to mr",
      templates: [],
      expected: "mr",
    },
    {
      name: "Disallowed language defaults to mr",
      templates: [{ organizationId: "org_1", is_default: true, language_code: "fr" }],
      expected: "mr",
    },
  ];

  for (const c of cases) {
    const mockDb = makeMockFirestore({ templates: c.templates });
    const { POST } = loadDonationRoute(mockDb);
    const req = new Request("https://pavtibook.online/api/donation", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgId: "org_1",
        amount: 501,
        donorName: "Test Donor",
        donorMobile: "9876543210",
        donationPurpose: "Festival Fund",
      }),
    });

    const res = await POST(req);
    assert.equal(res.status, 200, `${c.name}: expected 200`);
    const receiptWrite = mockDb.writes.find((w) => w.ref.collectionName === "receipts");
    assert.ok(receiptWrite, `${c.name}: receipt write expected`);
    assert.equal(receiptWrite.data.languageCode, c.expected, c.name);
    assert.equal(receiptWrite.data.language_code, c.expected, c.name);
  }
});

test("TraditionalReceipt respects receipt.languageCode when explicit languageCode is omitted and preserves Marathi fallback for legacy receipts", () => {
  const { TraditionalReceipt } = loadTsModule("src/components/receipt/TraditionalReceipt.tsx", {
    qrcode: { toDataURL: async () => "" },
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "../../lib/amountToWords": { AmountToWordsService: { convert: () => "Five Hundred One Only" } },
    "@/lib/amountToWords": { AmountToWordsService: { convert: () => "Five Hundred One Only" } },
  });

  const baseReceipt = {
    id: "rec_qr_1",
    receiptNumber: "PB-SD-2026-000001",
    amount: 501,
    purpose: "Donation",
    paymentMode: "UPI",
    paymentStatus: "paid",
    donorName: "Test Donor",
    createdAt: "2026-12-08T10:00:00.000Z",
  };
  const org = { id: "org_1", name: "Test Mandal", languageCode: "en" };

  // English receipt without explicit prop -> renders English labels
  const enHtml = ReactDOMServer.renderToStaticMarkup(
    React.createElement(TraditionalReceipt, {
      receipt: { ...baseReceipt, languageCode: "en" },
      organization: { ...org, languageCode: "mr" },
    }),
  );
  assert.match(enHtml, /Payment Method/);
  assert.match(enHtml, /Receipt No\./);

  // Hindi receipt without explicit prop -> renders Hindi labels
  const hiHtml = ReactDOMServer.renderToStaticMarkup(
    React.createElement(TraditionalReceipt, {
      receipt: { ...baseReceipt, languageCode: "hi" },
      organization: { ...org, languageCode: "en" },
    }),
  );
  assert.match(hiHtml, /भुगतान पद्धति/);
  assert.match(hiHtml, /रसीद क्रमांक/);

  // Legacy receipt without languageCode -> preserves Marathi fallback even if organization.languageCode is 'en'
  const legacyHtml = ReactDOMServer.renderToStaticMarkup(
    React.createElement(TraditionalReceipt, {
      receipt: { ...baseReceipt },
      organization: { ...org, languageCode: "en" },
    }),
  );
  assert.match(legacyHtml, /पेमेंट पद्धत/);
  assert.match(legacyHtml, /पावती क्र\./);
});
