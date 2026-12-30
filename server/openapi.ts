const response = {
  description: "Successful JSON response",
  content: { "application/json": { schema: { type: "object" } } },
};
const errorResponses = Object.fromEntries(
  [400, 401, 403, 404, 409].map((code) => [
    code,
    {
      description: (
        {
          400: "Invalid input",
          401: "API key required",
          403: "Insufficient scope",
          404: "Record not found",
          409: "Stock, revision or idempotency conflict",
        } as any
      )[code],
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["error"],
            properties: { error: { type: "string" } },
          },
        },
      },
    },
  ]),
);
const pathId = (name: string) => ({
  name,
  in: "path",
  required: true,
  schema: { type: "string" },
});
const read = (summary: string, parameters: any[] = []) => ({
  summary,
  security: [{ bearerAuth: [] }],
  parameters,
  responses: { "200": response, ...errorResponses },
});
export const openapi: Record<string, any> = {
  openapi: "3.1.0",
  info: {
    title: "Warehouse Configuration and Inventory API",
    version: "1.0.0",
    description:
      "Published releases are immutable snapshots with metre, kilogram and SKU base-UOM units. Live inventory is separate. Integration keys are read or operate scoped. Administer keys through the local web UI. Use an SSH tunnel for remote access. ASRS replay uses a separate simulation ledger; this API does not execute machine control.",
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
    schemas: {
      InventoryOperation: {
        type: "object",
        required: ["request_id", "kind", "reason"],
        properties: {
          request_id: {
            type: "string",
            maxLength: 120,
            description:
              "Unique idempotency key; retry the identical body with this key",
          },
          kind: {
            type: "string",
            enum: [
              "opening",
              "receipt",
              "return",
              "adjustment",
              "transfer",
              "status",
              "reserve",
              "reserve_sku",
              "dispatch",
              "cancel_reservation",
              "task_create",
              "task_pickup",
              "task_complete",
              "task_cancel",
              "task_fail",
              "task_redirect",
              "container_transfer",
            ],
          },
          reason: { type: "string", maxLength: 500 },
          sku: { type: "string" },
          quantity: {
            type: "string",
            pattern: "^-?[0-9]+(\\.[0-9]{1,6})?$",
            description: "Exact quantity in uom; adjustment may be negative",
          },
          uom: { type: "string" },
          location_id: { type: "string" },
          destination: { type: "string" },
          position_id: { type: "string" },
          reservation_id: { type: "string" },
          task_id: { type: "string" },
          task_type: {
            enum: ["delivery", "replenishment", "relocation"],
            description:
              "Explicit task_create purpose generates DEL-, RPL- or MOV- IDs. Omit to retain legacy relocation UUIDs.",
          },
          lot: { type: "string" },
          expiry: { type: "string", format: "date" },
          container: { type: "string" },
          status: { enum: ["available", "quarantine", "damaged", "blocked"] },
          expected_revision: { type: "integer" },
        },
      },
    },
  },
  paths: {
    "/api/v1/warehouses": { get: read("List configured warehouses") },
    "/api/v1/skus": {
      get: read("Read SKU master and UOM conversions", [
        { name: "q", in: "query", schema: { type: "string" } },
      ]),
    },
    "/api/v1/partners": { get: read("Read stores and suppliers") },
    "/api/v1/warehouses/{warehouseId}/published": {
      get: read(
        "Get the current published release; pin its release ID for consistent subsequent requests",
        [pathId("warehouseId")],
      ),
    },
    "/api/v1/releases/{releaseId}": {
      get: read(
        "Get a complete immutable release and SHA-256 checksum of recursive key-sorted compact UTF-8 JSON (excluding the checksum property)",
        [pathId("releaseId")],
      ),
    },
    ...Object.fromEntries(
      ["warehouse", "slotting", "inventory", "skus"].map((part) => [
        `/api/v1/releases/{releaseId}/${part}`,
        {
          get: read(`Get ${part} from the pinned release`, [
            pathId("releaseId"),
          ]),
        },
      ]),
    ),
    ...Object.fromEntries(
      [
        "locations",
        "equipment",
        "containers",
        "tasks",
        "reservations",
        "releases",
      ].map((part) => [
        `/api/v1/warehouses/{warehouseId}/${part}`,
        { get: read(`List ${part}`, [pathId("warehouseId")]) },
      ]),
    ),
    "/api/v1/warehouses/{warehouseId}/inventory": {
      get: read(
        "Read current operational inventory; quantities are distinct from planning targets",
        [
          pathId("warehouseId"),
          { name: "q", in: "query", schema: { type: "string" } },
        ],
      ),
      post: {
        summary:
          "Post an atomic inventory operation (operate key required); actor is recorded from the API key",
        parameters: [pathId("warehouseId")],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/InventoryOperation" },
            },
          },
        },
        responses: { "201": response, ...errorResponses },
      },
    },
    "/api/v1/warehouses/{warehouseId}/events": {
      get: read(
        "Read immutable stock events in ascending sequence; pass last sequence as after",
        [
          pathId("warehouseId"),
          {
            name: "after",
            in: "query",
            schema: { type: "integer", minimum: 0 },
          },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 1000 },
          },
        ],
      ),
    },
  },
};

const string = { type: "string" },
  number = { type: "number" },
  integer = { type: "integer" },
  object = { type: "object", additionalProperties: true };
const reference = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const array = (items: any) => ({ type: "array", items });
const record = (properties: Record<string, any>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: true,
});
Object.assign(openapi.components.schemas, {
  WarehouseSummary: record(
    {
      id: string,
      name: string,
      version_hash: string,
      updated_at: { type: "string", format: "date-time" },
    },
    ["id", "name", "version_hash"],
  ),
  SKU: record(
    {
      sku: string,
      name: string,
      base_uom: string,
      active: integer,
      revision: integer,
      attributes: object,
      uoms: array(record({ uom: string, factor: number })),
    },
    ["sku", "base_uom", "attributes", "uoms"],
  ),
  InventoryPosition: record(
    {
      id: string,
      warehouse_id: string,
      sku: string,
      base_uom: string,
      location_id: string,
      lot: string,
      expiry: string,
      status: {
        type: "string",
        enum: ["available", "quarantine", "damaged", "blocked"],
      },
      container: string,
      quantity_micro: integer,
      reserved_micro: integer,
      quantity_exact: string,
      reserved_exact: string,
      available_exact: string,
      quantity: number,
      reserved: number,
      available: number,
      revision: integer,
      physical_check: {
        type: "string",
        enum: ["UNVERIFIED", "ITEM_CHECKED", "FAILED"],
      },
      physical_reason: string,
    },
    [
      "id",
      "sku",
      "base_uom",
      "location_id",
      "quantity_micro",
      "reserved_micro",
      "quantity_exact",
      "available_exact",
    ],
  ),
  Location: record(
    {
      warehouse_id: string,
      id: string,
      kind: string,
      rack_id: { type: ["string", "null"] },
      level: { type: ["integer", "null"] },
      slot: { type: ["integer", "null"] },
      details: object,
    },
    ["warehouse_id", "id", "kind", "details"],
  ),
  Warehouse: record(
    {
      id: string,
      name: string,
      version_hash: string,
      time_zone: string,
      project: object,
      geometry: object,
      locations: array(reference("Location")),
      equipment: array(object),
      containers: array(object),
    },
    ["id", "project", "geometry", "locations"],
  ),
  Slotting: record(
    {
      schema: string,
      strategy: string,
      project: object,
      settings: object,
      assignments: array(object),
      validation: object,
      summary: object,
    },
    ["schema", "assignments", "validation"],
  ),
  Release: record(
    {
      schema: { const: "layout_generator_release/v1" },
      api_version: { const: "v1" },
      id: string,
      warehouse_id: string,
      version: integer,
      name: string,
      published_at: { type: "string", format: "date-time" },
      checksum: string,
      units: object,
      warehouse: reference("Warehouse"),
      skus: array(reference("SKU")),
      partners: array(object),
      slotting: reference("Slotting"),
      inventory: array(reference("InventoryPosition")),
      inventory_event_sequence: integer,
      planning_inputs: object,
      validation: object,
    },
    [
      "id",
      "warehouse_id",
      "version",
      "checksum",
      "warehouse",
      "slotting",
      "inventory",
      "inventory_event_sequence",
    ],
  ),
  StockEvent: record(
    {
      sequence: integer,
      id: string,
      request_id: string,
      kind: string,
      actor: string,
      reason: string,
      created_at: { type: "string", format: "date-time" },
      result: object,
      lines: array(
        record(
          {
            position_id: string,
            sku: string,
            location_id: string,
            base_uom: string,
            lot: string,
            expiry: string,
            status: string,
            container: string,
            quantity_delta_micro: integer,
            reserved_delta_micro: integer,
            quantity_delta: number,
            reserved_delta: number,
          },
          [
            "position_id",
            "sku",
            "location_id",
            "quantity_delta_micro",
            "reserved_delta_micro",
          ],
        ),
      ),
    },
    ["sequence", "kind", "actor", "lines"],
  ),
  InventorySnapshot: record(
    {
      warehouse_id: string,
      inventory_event_sequence: integer,
      inventory: array(reference("InventoryPosition")),
    },
    ["warehouse_id", "inventory_event_sequence", "inventory"],
  ),
  Task: record(
    {
      id: string,
      warehouse_id: string,
      source_position_id: string,
      destination: string,
      container: string,
      status: {
        type: "string",
        enum: ["reserved", "in_transit", "failed", "cancelled", "completed"],
      },
      reference: string,
      items: array(
        record({
          position_id: string,
          sku: string,
          quantity_micro: integer,
          reservation_id: string,
          transit_position_id: { type: ["string", "null"] },
        }),
      ),
    },
    ["id", "status", "items"],
  ),
  OrderLine: record(
    {
      dataset_id: string,
      source_row: integer,
      date: { type: "string", format: "date" },
      source_time: string,
      sku: string,
      store: string,
      quantity_ea: number,
      conversion: number,
      uom: string,
      order_reference: string,
    },
    ["dataset_id", "source_row", "date", "sku", "quantity_ea"],
  ),
});
const resultSchema = (schema: any) => ({
  description: "Successful JSON response",
  content: { "application/json": { schema } },
});
const setRead = (path: string, schema: any) => {
  openapi.paths[path].get.responses["200"] = resultSchema(schema);
};
setRead("/api/v1/warehouses", array(reference("WarehouseSummary")));
setRead("/api/v1/skus", array(reference("SKU")));
setRead("/api/v1/partners", array(object));
setRead("/api/v1/warehouses/{warehouseId}/published", reference("Release"));
setRead("/api/v1/releases/{releaseId}", reference("Release"));
setRead(
  "/api/v1/warehouses/{warehouseId}/inventory",
  array(reference("InventoryPosition")),
);
setRead(
  "/api/v1/warehouses/{warehouseId}/events",
  array(reference("StockEvent")),
);
setRead("/api/v1/warehouses/{warehouseId}/tasks", array(reference("Task")));
for (const [part, schema] of Object.entries({
  warehouse: reference("Warehouse"),
  slotting: reference("Slotting"),
  inventory: array(reference("InventoryPosition")),
  skus: array(reference("SKU")),
}))
  setRead(
    `/api/v1/releases/{releaseId}/${part}`,
    record(
      {
        release_id: string,
        version: integer,
        checksum: string,
        units: object,
        data: schema,
      },
      ["release_id", "version", "data"],
    ),
  );
for (const part of [
  "locations",
  "equipment",
  "containers",
  "reservations",
  "releases",
])
  setRead(
    `/api/v1/warehouses/{warehouseId}/${part}`,
    array(part === "locations" ? reference("Location") : object),
  );
openapi.paths["/api/v1/warehouses/{warehouseId}/inventory-snapshot"] = {
  get: {
    ...read("Get a consistent inventory snapshot and exact event-feed cursor", [
      pathId("warehouseId"),
    ]),
    responses: {
      "200": resultSchema(reference("InventorySnapshot")),
      ...errorResponses,
    },
  },
};
openapi.paths["/api/v1/datasets"] = {
  get: {
    ...read("List historical order datasets and retained-line availability"),
    responses: { "200": resultSchema(array(object)), ...errorResponses },
  },
};
openapi.paths["/api/v1/datasets/{datasetId}/calendar"] = {
  get: {
    ...read("Read observed input dates and months only", [pathId("datasetId")]),
    responses: {
      "200": resultSchema(
        record(
          {
            dataset_id: string,
            raw_count: integer,
            dates: array(string),
            months: array(string),
          },
          ["dataset_id", "raw_count", "dates", "months"],
        ),
      ),
      ...errorResponses,
    },
  },
};
openapi.paths["/api/v1/datasets/{datasetId}/line-feed"] = {
  get: {
    ...read(
      "Read retained order lines using a stable source-row cursor; no offset scans",
      [
        pathId("datasetId"),
        ...["after", "limit", "start", "end"].map((name) => ({
          name,
          in: "query",
          schema: ["after", "limit"].includes(name)
            ? {
                type: "integer",
                minimum: name === "after" ? 0 : 1,
                ...(name === "limit"
                  ? { maximum: 5000, default: 5000 }
                  : { default: 0 }),
              }
            : { type: "string", format: "date" },
        })),
      ],
    ),
    responses: {
      "200": resultSchema(
        record(
          {
            rows: array(reference("OrderLine")),
            next_after: integer,
            done: { type: "boolean" },
          },
          ["rows", "next_after", "done"],
        ),
      ),
      ...errorResponses,
    },
  },
};
for (const kind of ["lines", "daily", "baskets"]) {
  const parameters = [
    pathId("datasetId"),
    ...["sku", "start", "end", "limit", "offset"].map((name) => ({
      name,
      in: "query",
      schema: ["limit", "offset"].includes(name)
        ? {
            type: "integer",
            minimum: name === "limit" ? 1 : 0,
            ...(name === "limit" ? { maximum: 500, default: 100 } : {}),
          }
        : { type: "string" },
    })),
  ];
  openapi.paths[`/api/v1/datasets/{datasetId}/${kind}`] = {
    get: {
      ...read(
        `Read paginated ${kind}; original clock time is source local without an inferred timezone`,
        parameters,
      ),
      responses: {
        "200": resultSchema(
          record(
            {
              rows: array(kind === "lines" ? reference("OrderLine") : object),
              total: integer,
              limit: integer,
              offset: integer,
            },
            ["rows", "total", "limit", "offset"],
          ),
        ),
        ...errorResponses,
      },
    },
  };
}
openapi.components.schemas.InventoryOperation.oneOf = [
  {
    properties: { kind: { enum: ["opening", "receipt", "return"] } },
    required: ["sku", "quantity", "location_id"],
  },
  {
    properties: { kind: { enum: ["adjustment", "reserve"] } },
    required: ["position_id", "quantity"],
  },
  {
    properties: { kind: { const: "reserve_sku" } },
    required: ["sku", "quantity"],
  },
  {
    properties: { kind: { enum: ["transfer", "task_create"] } },
    required: ["position_id", "quantity", "destination"],
  },
  {
    properties: { kind: { const: "container_transfer" } },
    required: ["container", "destination"],
  },
  {
    properties: { kind: { const: "status" } },
    required: ["position_id", "quantity", "status"],
  },
  {
    properties: { kind: { enum: ["dispatch", "cancel_reservation"] } },
    required: ["reservation_id"],
  },
  {
    properties: {
      kind: {
        enum: ["task_pickup", "task_complete", "task_cancel", "task_fail"],
      },
    },
    required: ["task_id"],
  },
  {
    properties: { kind: { const: "task_redirect" } },
    required: ["task_id", "destination"],
  },
];

// Station integrations use the same contracts as the automatic demonstration.
openapi.info.version = "1.1.0";
const asrsSchema = openapi.components.schemas;
const quantityText = {
  type: "string",
  pattern: "^[0-9]+(\\.[0-9]{1,6})?$",
  description: "Exact base-UOM quantity, up to six decimal places",
};
const taskIdentity = {
  request_id: { type: "string", minLength: 1, maxLength: 240 },
  reason: { type: "string", minLength: 1, maxLength: 500 },
  station_id: string,
  tote_id: string,
  sku: string,
  expected_task_revision: { type: "integer", minimum: 1 },
  expected_tote_revision: { type: "integer", minimum: 1 },
};
const taskRequest = (extra: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties: {
    ...taskIdentity,
    slot_id: {
      type: "string",
      description: "Required on all tasks with a tracked slot",
    },
    ...extra,
  },
  required: [...Object.keys(taskIdentity), ...required],
});
asrsSchema.AsrsMovementConfirmation = taskRequest(
  { step: { enum: ["pickup", "station_arrival", "return"] } },
  ["step"],
);
asrsSchema.AsrsStockVerification = taskRequest(
  { observed_quantity: quantityText },
  ["observed_quantity"],
);
asrsSchema.AsrsPickConfirmation = taskRequest(
  {
    lines: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["source_row", "picked_quantity"],
        properties: {
          source_row: { type: "integer" },
          picked_quantity: quantityText,
        },
      },
    },
    remaining_quantity: quantityText,
  },
  ["lines", "remaining_quantity"],
);
asrsSchema.AsrsRefillConfirmation = taskRequest(
  {
    source_position_id: string,
    expected_source_revision: { type: "integer", minimum: 1 },
    added_quantity: quantityText,
    resulting_quantity: quantityText,
  },
  [
    "source_position_id",
    "expected_source_revision",
    "added_quantity",
    "resulting_quantity",
  ],
);
asrsSchema.AsrsEmpty = taskRequest({ observed_quantity: quantityText }, [
  "observed_quantity",
  "slot_id",
]);
asrsSchema.AsrsReplacement = taskRequest(
  {
    previous_tote_id: string,
    lot: string,
    gross_weight_kg: { type: "number", exclusiveMinimum: 0 },
    source_position_id: string,
    expected_source_revision: { type: "integer", minimum: 1 },
    added_quantity: quantityText,
  },
  [
    "previous_tote_id",
    "lot",
    "gross_weight_kg",
    "slot_id",
    "source_position_id",
    "expected_source_revision",
    "added_quantity",
  ],
);
asrsSchema.AsrsManualHandoff = {
  type: "object",
  required: ["request_id", "reason", "source_row"],
  properties: {
    request_id: taskIdentity.request_id,
    reason: taskIdentity.reason,
    source_row: { type: "integer", minimum: 1 },
  },
};
asrsSchema.AsrsLiveOrder = {
  type: "object",
  properties: {
    request_id: taskIdentity.request_id,
    reason: taskIdentity.reason,
    store: string,
    sku: string,
    quantity: quantityText,
    order_reference: string,
  },
  required: [
    "request_id",
    "reason",
    "store",
    "sku",
    "quantity",
    "order_reference",
  ],
};
asrsSchema.AsrsException = taskRequest({ code: string }, ["code"]);
asrsSchema.AsrsExceptionResolution = taskRequest(
  {
    resolution: { enum: ["retry", "adjust_count"] },
    observed_quantity: {
      ...quantityText,
      description:
        "Required for adjust_count; creates a separate count adjustment",
    },
  },
  ["resolution"],
);
asrsSchema.AsrsReceipt = {
  type: "object",
  required: [
    "request_id",
    "reason",
    "sku",
    "quantity",
    "source_reference",
    "expected_source_revision",
  ],
  properties: {
    request_id: taskIdentity.request_id,
    reason: taskIdentity.reason,
    sku: string,
    quantity: quantityText,
    source_reference: string,
    lot: string,
    source_position_id: string,
    expected_source_revision: { type: "integer", minimum: 1 },
    kind: { enum: ["receipt", "return"] },
    source_row: {
      type: "integer",
      description:
        "Required for a return; must match an unreconciled negative source row",
    },
    verified: {
      type: "boolean",
      description: "Returns require true after stock verification",
    },
  },
};
asrsSchema.AsrsTask = {
  type: "object",
  properties: {
    id: string,
    station_id: string,
    tote_id: string,
    previous_tote_id: string,
    slot_id: string,
    load_id: string,
    zone_id: string,
    lot: string,
    location_rule: string,
    mode: string,
    sku: string,
    kind: { enum: ["pick", "refill"] },
    state: string,
    revision: { type: "integer" },
    requested_micro: { type: "integer" },
    confirmed_micro: { type: "integer" },
    verified_micro: { type: ["integer", "null"] },
    before_micro: { type: "integer" },
    after_micro: { type: "integer" },
    last_request_id: string,
    lines: array(object),
    action: {
      description:
        "Next permitted command, stable request ID, ready_at in elapsed simulation seconds, and suggested body",
      type: ["object", "null"],
    },
    exception: string,
  },
};
asrsSchema.AsrsConfirmationResult = {
  type: "object",
  properties: {
    task_id: string,
    state: string,
    task_revision: { type: "integer" },
    tote_id: string,
    tote_revision: { type: "integer" },
    tote_quantity: quantityText,
    confirmed_quantity: quantityText,
    event_sequence: { type: "integer" },
  },
};
asrsSchema.AsrsStockPosition = {
  type: "object",
  properties: {
    id: string,
    sku: string,
    location: string,
    quantity_micro: { type: "integer" },
    reserved_micro: { type: "integer" },
    available_micro: { type: "integer" },
    revision: { type: "integer" },
  },
};
const asrsPrefix = "/api/v1/asrs/runs/{runId}";
for (const [path, summary] of [
  [
    "snapshot",
    "Read committed run state, balances, task/action history and a consistent event cursor",
  ],
  [
    "tasks",
    "Read paginated task instructions and confirmation history; filters: after, limit, station_id, state",
  ],
  ["stock", "Read tote and finite supply stock; optional sku filter"],
  [
    "manual-review",
    "Human review queue for unslotted order lines. Filter by sku and status (open or handed_off), paginate using after and limit.",
  ],
  [
    "orders",
    "Read source order fulfillment; filters: after, limit, sku, status, date",
  ],
  [
    "events",
    "Read immutable stock/work events after a durable sequence cursor; filters: after, limit, sku, source_row, kind",
  ],
])
  openapi.paths[`${asrsPrefix}/${path}`] = {
    get: read(summary, [pathId("runId")]),
  };
openapi.paths[`${asrsPrefix}/stations/{stationId}/task`] = {
  get: read("Read current station work, or task:null when empty", [
    pathId("runId"),
    pathId("stationId"),
  ]),
};
for (const [path, schema, summary] of [
  [
    "manual-review",
    "AsrsManualHandoff",
    "Record a handoff to a person without posting stock or completing an order",
  ],
  ["confirm-empty", "AsrsEmpty", "Confirm zero and divert empty to collection"],
  [
    "confirm-replacement",
    "AsrsReplacement",
    "Verify the replacement ID, lot, weight and reserved supply",
  ],
  [
    "orders",
    "AsrsLiveOrder",
    "Submit one new order to a live or repeating run",
  ],
  [
    "confirm-movement",
    "AsrsMovementConfirmation",
    "Confirm tote pickup, station arrival or return; no stock deduction",
  ],
  [
    "verify-stock",
    "AsrsStockVerification",
    "Verify stock before picking/refilling; mismatches block the task",
  ],
  [
    "confirm-pick",
    "AsrsPickConfirmation",
    "Deduct actual picked quantities and update orders atomically",
  ],
  [
    "confirm-refill",
    "AsrsRefillConfirmation",
    "Transfer reserved finite supply into a verified tote atomically",
  ],
  [
    "report-exception",
    "AsrsException",
    "Block affected work while retaining stock and reservations",
  ],
  [
    "resolve-exception",
    "AsrsExceptionResolution",
    "Resolve a blocked task through retry or an audited count correction",
  ],
  [
    "receipts",
    "AsrsReceipt",
    "Record incoming supply or a verified source return",
  ],
]) {
  const receipt =
    path === "receipts" || path === "orders" || path === "manual-review";
  const endpoint = receipt
    ? `${asrsPrefix}/${path}`
    : `${asrsPrefix}/tasks/{taskId}/${path}`;
  openapi.paths[endpoint] = {
    ...openapi.paths[endpoint],
    post: {
      summary: `${summary} (operate key required)`,
      security: [{ bearerAuth: [] }],
      description:
        path === "manual-review"
          ? "Record the operator or external work reference in reason. Allowed after a run ends. Retry the identical body with the same request_id."
          : "Run must be running. Actor derives from the API key. Retry an identical request with the same request_id for the original committed result, even after the run ends. A changed body or stale revision returns 409. All quantities are exact base units. Simulated and external clients use the same transaction handler.",
      parameters: [pathId("runId"), ...(receipt ? [] : [pathId("taskId")])],
      requestBody: {
        required: true,
        content: { "application/json": { schema: reference(schema) } },
      },
      responses: {
        "200": {
          ...response,
          content: {
            "application/json": {
              schema: receipt ? object : reference("AsrsConfirmationResult"),
            },
          },
        },
        ...errorResponses,
      },
    },
  };
}
