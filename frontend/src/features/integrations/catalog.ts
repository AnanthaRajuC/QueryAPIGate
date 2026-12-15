// What QueryAPIGate connects to, as the Integrations screen lists it. Each entry says how it is connected:
//  - with a form the Console already has (a connection, a destination, a CDC source, a webhook), opened filled in;
//  - by pointing an AI client at the MCP server, or a reporting tool at a saved query: what to paste into it;
//  - by server settings - environment variables, read at startup. The Console can't set those (they hold what would let
//    an administrator redirect sign-in or the audit log), so it builds the lines to add to the deployment.

export const REPO = 'https://github.com/AnanthaRajuC/QueryAPIGate/blob/main';

/** What the New connection form starts with. `kind`: a database type, or 'files'. */
export interface ConnectionPreset {
  kind: string;
  port?: string;
  storage?: string;
}

export interface SetupField {
  env: string;
  label: string;
  placeholder: string;
  hint?: string;
  required?: boolean;
  /** A secret: never typed here - the line names a file the server reads it from (NAME_FILE). */
  secretFile?: string;
}

export type Action =
  | { type: 'connection'; label?: string; preset: ConnectionPreset }
  | { type: 'destination'; label?: string }
  | { type: 'cdc' }
  | { type: 'webhook' }
  | { type: 'mcp'; client: 'claude' | 'cursor' | 'vscode' | 'other' }
  /** A card of Connect an app, which has what to paste (ConnectApp.tsx). */
  | { type: 'app'; card: 'superset' }
  | { type: 'setup'; fields: SetupField[]; note?: string; after?: string };

export interface Integration {
  id: string;
  name: string;
  /** A key of LOGOS; without one, the name's first letter. */
  logo?: string;
  line: string;
  /** Other names it's searched by. */
  also?: string;
  experimental?: boolean;
  /** Its guide or reference, in the repository. */
  doc: string;
  /** A Redis-compatible server: the name the server reports for what QUERYAPIGATE_REDIS_URL reaches. It is set up
   * only when that name is this one - the URL alone can't tell Redis from Valkey. */
  server?: string;
  actions: Action[];
}

export interface Section {
  title: string;
  items: Integration[];
  /** Its sub-tab's path segment, in a category that has them (`kinds`). */
  id?: string;
  /** What its sub-tab's tooltip says it holds. */
  hint?: string;
}

/** A tab of the screen. */
export interface Category {
  id: string;
  title: string;
  line: string;
  sections: Section[];
  /** Sub-tabs by section - All, then one a section - at /integrations/<id>/<section id>. */
  kinds?: boolean;
}

/** Superset's guide: its card here, and the one on Connect an app. */
export const SUPERSET_DOC = 'how-to/72-build-reports-in-superset.md';

const CACHE_DOC = 'documentation/INSTALLATION_AND_SETUP.md#shared-response-cache-redis';
/** A Redis-compatible server for the response cache and shared rate limits: an instance you run already, named by
 * QUERYAPIGATE_REDIS_URL. Which one a URL reaches, the server says (Settings' Cache backend: "Valkey 8.1.12 (...)"). */
const cacheServer = (
  id: string,
  name: string,
  line: string,
  host: string,
  extra: Partial<Integration> & { note?: string } = {},
): Integration => {
  const { note, ...rest } = extra;
  return {
    id,
    name,
    line,
    server: name,
    also: 'cache redis rate limits shared instances',
    doc: CACHE_DOC,
    actions: [
      {
        type: 'setup',
        fields: [
          {
            env: 'QUERYAPIGATE_REDIS_URL',
            label: 'URL',
            placeholder: `redis://${host}:6379/0`,
            hint: 'rediss:// for TLS. A database number after the port keeps it apart from other users.',
            required: true,
          },
        ],
        note,
        after:
          'A URL with a password belongs in a file: set QUERYAPIGATE_REDIS_URL_FILE to its path instead. Every instance pointed at it shares the cache and the rate limits.',
      },
    ],
    ...rest,
  };
};

const DB_DOC = 'documentation/DATABASE_CONNECTION_CONFIGURATION.md';
const CONNECT = 'how-to/02-connect-a-database.md';
const database = (
  id: string,
  name: string,
  line: string,
  preset: ConnectionPreset,
  extra: Partial<Integration> = {},
): Integration => ({
  id,
  name,
  logo: id,
  line,
  doc: CONNECT,
  actions: [{ type: 'connection', preset }],
  ...extra,
});

export const CATALOG: Category[] = [
  {
    id: 'data',
    title: 'Data sources',
    line: 'What your queries read. Grants, masking and the audit trail work the same on all of them.',
    kinds: true,
    sections: [
      {
        id: 'relational',
        title: 'Relational',
        hint: 'Tables and SQL: PostgreSQL, MySQL, SQLite and the rest',
        items: [
          database(
            'postgresql',
            'PostgreSQL',
            'Also YugabyteDB, PgBouncer, RDS, Aurora, Cloud SQL, Neon, Supabase and TimescaleDB.',
            { kind: 'postgres', port: '5432' },
            { also: 'citus pgvector alloydb' },
          ),
          database('mysql', 'MySQL and MariaDB', 'Also RDS, Aurora and Cloud SQL.', {
            kind: 'mysql',
            port: '3306',
          }),
          database('sqlite', 'SQLite', 'A database file on this server.', { kind: 'sqlite' }),
          database(
            'h2',
            'H2',
            'Needs Java: the -h2 image has it.',
            { kind: 'h2' },
            { logo: 'h2database', experimental: true },
          ),
          {
            id: 'jdbc',
            name: 'JDBC database',
            line: 'Oracle, SQL Server, DB2, Snowflake and others, through a driver jar.',
            also: 'jdbc',
            experimental: true,
            doc: 'how-to/03-connect-via-generic-jdbc.md',
            actions: [{ type: 'connection', preset: { kind: 'jdbc' } }],
          },
        ],
      },
      {
        id: 'analytical',
        title: 'Analytical',
        hint: 'OLAP: columnar engines and query engines over a lake',
        items: [
          database('clickhouse', 'ClickHouse', 'Over its native protocol.', {
            kind: 'clickhouse',
            port: '9000',
          }),
          database('duckdb', 'DuckDB', 'A database file on this server, for analytics.', { kind: 'duckdb' }),
          database(
            'trino',
            'Trino',
            'One connection to many catalogs, Iceberg and Delta among them.',
            { kind: 'trino', port: '8080' },
            { experimental: true, doc: 'how-to/61-connect-to-trino.md' },
          ),
        ],
      },
      {
        id: 'nosql',
        title: 'NoSQL',
        hint: 'Document databases',
        items: [
          database(
            'mongodb',
            'MongoDB',
            'find() queries. Also FerretDB.',
            { kind: 'mongo', port: '27017' },
            { doc: 'how-to/04-connect-to-mongodb.md' },
          ),
        ],
      },
      {
        id: 'files',
        title: 'Files',
        hint: 'CSV, Parquet and JSON files in a folder on this server',
        items: [
          {
            id: 'local-files',
            name: 'Files on this server',
            line: 'Folders the server can read.',
            also: 'parquet csv json local',
            doc: DB_DOC,
            actions: [{ type: 'connection', label: 'Read files', preset: { kind: 'files' } }],
          },
        ],
      },
      {
        id: 'object-storage',
        title: 'Object storage',
        hint: 'Files in a bucket: S3, Google Cloud Storage, R2',
        items: [
          {
            id: 's3',
            name: 'Amazon S3',
            logo: 'amazons3',
            line: 'And S3-compatible storage, such as MinIO.',
            also: 'minio parquet bucket',
            doc: 'how-to/41-publish-files-in-s3-as-an-api.md',
            actions: [{ type: 'connection', label: 'Read files', preset: { kind: 'files', storage: 's3' } }],
          },
          {
            id: 'gcs',
            name: 'Google Cloud Storage',
            logo: 'googlecloudstorage',
            line: 'With an HMAC key.',
            also: 'gcs parquet bucket',
            doc: DB_DOC,
            actions: [{ type: 'connection', label: 'Read files', preset: { kind: 'files', storage: 'gcs' } }],
          },
          {
            id: 'r2',
            name: 'Cloudflare R2',
            logo: 'cloudflare',
            line: 'With your account ID and an R2 API token.',
            also: 'parquet bucket',
            doc: DB_DOC,
            actions: [{ type: 'connection', label: 'Read files', preset: { kind: 'files', storage: 'r2' } }],
          },
        ],
      },
      {
        id: 'cache',
        title: 'Cache',
        hint: 'Where cached responses and shared rate limits live: Redis, Valkey, Dragonfly, Garnet',
        items: [
          cacheServer(
            'redis',
            'Redis',
            'The response cache and rate limits, shared by every instance. Redis 7 is tested.',
            'redis.internal',
            { logo: 'redis' },
          ),
          cacheServer(
            'valkey',
            'Valkey',
            'The open-source fork of Redis, in its place. Valkey 8 is tested.',
            'valkey.internal',
            { logo: 'valkey' },
          ),
          cacheServer(
            'dragonfly',
            'Dragonfly',
            'Speaks Redis’s protocol, multi-threaded. Dragonfly 2.1 is tested.',
            'dragonfly.internal',
            { logo: 'dragonfly' },
          ),
          cacheServer(
            'garnet',
            'Garnet',
            'Microsoft’s Redis-compatible server. Garnet 2.2 is tested, started with --lua true.',
            'garnet.internal',
            {
              logo: 'garnet',
              note: 'Start Garnet with --lua true: without Lua, the shared rate limits fall back to counting per instance.',
            },
          ),
        ],
      },
    ],
  },
  {
    id: 'agents',
    title: 'AI agents',
    line: 'Your saved queries as tools an AI agent can call, over MCP.',
    sections: [
      {
        title: 'Clients',
        items: [
          {
            id: 'claude',
            name: 'Claude Code',
            logo: 'claude',
            line: 'Added with one command.',
            also: 'anthropic mcp',
            doc: 'how-to/24-let-an-agent-call-your-queries-via-mcp.md',
            actions: [{ type: 'mcp', client: 'claude' }],
          },
          {
            id: 'cursor',
            name: 'Cursor',
            logo: 'cursor',
            line: 'An entry in its mcp.json.',
            also: 'mcp',
            doc: 'documentation/MCP.md',
            actions: [{ type: 'mcp', client: 'cursor' }],
          },
          {
            id: 'copilot',
            name: 'GitHub Copilot',
            logo: 'githubcopilot',
            line: "VS Code's agent mode.",
            also: 'vscode mcp',
            doc: 'documentation/MCP.md',
            actions: [{ type: 'mcp', client: 'vscode' }],
          },
          {
            id: 'mcp',
            name: 'Any MCP client',
            logo: 'modelcontextprotocol',
            line: 'One that speaks streamable HTTP: LangChain, the MCP SDKs, your own agent.',
            also: 'langchain sdk openai',
            doc: 'documentation/MCP.md',
            actions: [{ type: 'mcp', client: 'other' }],
          },
        ],
      },
      {
        title: 'Models',
        items: [
          {
            id: 'embeddings',
            name: 'Embeddings',
            logo: 'ollama',
            line: 'Ollama, vLLM, OpenAI: text searched by meaning, with pgvector.',
            also: 'semantic search vector openai azure',
            experimental: true,
            doc: 'documentation/API.md#semantic-search',
            actions: [
              {
                type: 'setup',
                fields: [
                  {
                    env: 'QUERYAPIGATE_EMBEDDING_URL',
                    label: 'Endpoint',
                    placeholder: 'http://ollama.internal:11434/v1/embeddings',
                    hint: 'The full URL of an OpenAI-compatible embeddings endpoint.',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_EMBEDDING_MODEL',
                    label: 'Model',
                    placeholder: 'nomic-embed-text',
                    required: true,
                  },
                ],
                after:
                  'If the endpoint needs a token, set QUERYAPIGATE_EMBEDDING_API_KEY where you keep secrets too.',
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'events',
    title: 'Events',
    line: 'Events sent to your systems as they happen, and changes that come in from a database.',
    sections: [
      {
        title: 'Going out',
        items: [
          {
            id: 'webhooks',
            name: 'Webhooks',
            line: 'Signed events POSTed to your own URL.',
            also: 'slack n8n zapier http callback',
            experimental: true,
            doc: 'documentation/API.md',
            actions: [{ type: 'webhook' }],
          },
        ],
      },
      {
        title: 'Coming in',
        items: [
          {
            id: 'debezium',
            name: 'Debezium Server',
            line: "Changes from a database's log, for live queries.",
            also: 'cdc kafka change data capture',
            experimental: true,
            doc: 'how-to/67-push-new-results-when-the-data-changes.md',
            actions: [{ type: 'cdc' }],
          },
        ],
      },
    ],
  },
  {
    id: 'delivery',
    title: 'Delivery',
    line: 'Saved query results delivered as files, on a schedule or on demand, or read by a reporting tool.',
    sections: [
      {
        title: 'Files',
        items: [
          {
            id: 'exports',
            name: 'File exports',
            line: 'Results delivered to S3, Google Cloud Storage, R2 or a folder.',
            also: 'destination bucket s3 gcs r2 minio schedule partner',
            doc: 'how-to/44-deliver-a-daily-file-to-a-partners-bucket.md',
            actions: [{ type: 'destination' }],
          },
        ],
      },
      {
        title: 'Reports and dashboards',
        items: [
          {
            id: 'superset',
            name: 'Apache Superset',
            logo: 'apachesuperset',
            line: 'Charts, dashboards and emailed reports that read your saved queries.',
            also: 'bi reporting charts dashboard duckdb parquet preset',
            doc: SUPERSET_DOC,
            actions: [{ type: 'app', card: 'superset' }],
          },
        ],
      },
    ],
  },
  {
    id: 'sign-in',
    title: 'Sign-in',
    line: 'Your identity provider (Keycloak, Okta, Auth0, Entra ID, Cognito, Firebase): people sign in to the Console with it, and hosted AI agents to the MCP server.',
    sections: [
      {
        title: 'Sign-in',
        items: [
          {
            id: 'sso',
            name: 'Console sign-in (SSO)',
            logo: 'openid',
            line: 'Administrators sign in through OpenID Connect.',
            also: 'oidc keycloak okta auth0 entra azure google',
            doc: 'how-to/48-sign-in-to-the-console-through-your-identity-provider.md',
            actions: [
              {
                type: 'setup',
                fields: [
                  {
                    env: 'QUERYAPIGATE_SSO_ISSUER',
                    label: 'Issuer',
                    placeholder: 'https://idp.example.com/realms/acme',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_SSO_CLIENT_ID',
                    label: 'Client ID',
                    placeholder: 'queryapigate',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_SSO_CLIENT_SECRET',
                    label: 'Client secret',
                    placeholder: '',
                    secretFile: '/run/secrets/sso_client_secret',
                  },
                  {
                    env: 'QUERYAPIGATE_SSO_REDIRECT_URL',
                    label: 'Redirect URL',
                    placeholder: 'https://data.example.com/auth/sso/callback',
                    hint: 'Register this one at the provider too. It ends with /auth/sso/callback.',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_SSO_ROLES',
                    label: 'Groups to roles',
                    placeholder: 'owner=qag-owners,admin=qag-admins',
                    required: true,
                  },
                ],
              },
            ],
          },
          {
            id: 'jwt',
            name: "Your app's users (JWT)",
            logo: 'jsonwebtokens',
            line: 'Each calls the API as themselves, with the token they already have.',
            also: 'jwks oidc keycloak okta auth0 entra cognito firebase',
            doc: 'documentation/API.md#signed-in-users-jwt',
            actions: [
              {
                type: 'setup',
                fields: [
                  {
                    env: 'QUERYAPIGATE_JWT_JWKS_URL',
                    label: 'JWKS URL',
                    placeholder: 'https://idp.example.com/.well-known/jwks.json',
                    hint: "The provider's published signing keys.",
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_JWT_ISSUER',
                    label: 'Issuer',
                    placeholder: 'https://idp.example.com/',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_JWT_AUDIENCE',
                    label: 'Audience',
                    placeholder: 'queryapigate',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_JWT_ROLE',
                    label: 'Role',
                    placeholder: 'app-user',
                    hint: 'The role whose grants every signed-in user gets. Create it under Access first.',
                    required: true,
                  },
                ],
              },
            ],
          },
          {
            id: 'mcp-oauth',
            name: 'Sign-in for AI clients',
            logo: 'openid',
            line: 'Hosted agents sign in to the MCP server through OAuth.',
            also: 'oauth mcp keycloak',
            doc: 'how-to/46-let-ai-clients-sign-in-through-your-identity-provider.md',
            actions: [
              {
                type: 'setup',
                fields: [
                  {
                    env: 'QUERYAPIGATE_MCP_RESOURCE_URL',
                    label: "The MCP server's URL",
                    placeholder: 'https://data.example.com/mcp',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_MCP_AUTH_SERVER',
                    label: 'Issuer',
                    placeholder: 'https://idp.example.com/realms/acme',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_MCP_ROLE',
                    label: 'Role',
                    placeholder: 'analyst',
                    hint: 'The role whose grants every agent gets. Create it under Access first.',
                    required: true,
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'secrets',
    title: 'Secrets',
    line: "Your secret store: a connection's password named by reference and read when it opens - never written anywhere - and short-lived database logins.",
    sections: [
      {
        title: 'Secret stores',
        items: [
          {
            id: 'vault',
            name: 'HashiCorp Vault',
            logo: 'vault',
            line: 'And OpenBao: secrets by reference, and short-lived database logins.',
            also: 'openbao',
            doc: 'how-to/56-use-short-lived-database-credentials-from-vault.md',
            actions: [
              {
                type: 'setup',
                fields: [
                  {
                    env: 'QUERYAPIGATE_VAULT_ADDR',
                    label: 'Address',
                    placeholder: 'https://vault.example.com:8200',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_VAULT_TOKEN_FILE',
                    label: 'Token file',
                    placeholder: '/run/secrets/vault_token',
                    hint: 'Read again at each sign-in. The guide has Kubernetes and AppRole sign-in.',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_VAULT_PATHS',
                    label: 'Paths it may read',
                    placeholder: 'secret/data/queryapigate/',
                  },
                  {
                    env: 'QUERYAPIGATE_VAULT_DATABASE_ROLES',
                    label: 'Database roles it may use',
                    placeholder: 'reporting@db.internal',
                    hint: 'For short-lived logins; the guide has the format.',
                  },
                ],
              },
            ],
          },
          {
            id: 'aws-sm',
            name: 'AWS Secrets Manager',
            line: 'Secrets by reference.',
            also: 'amazon',
            experimental: true,
            doc: 'documentation/API.md#secrets-from-files-and-secrets-managers',
            actions: [
              {
                type: 'setup',
                fields: [
                  { env: 'QUERYAPIGATE_AWS_REGION', label: 'Region', placeholder: 'eu-west-1' },
                  {
                    env: 'QUERYAPIGATE_AWS_SECRET_PREFIXES',
                    label: 'Secrets it may read',
                    placeholder: 'queryapigate/',
                    hint: 'What their names begin with.',
                    required: true,
                  },
                ],
                after:
                  "The server uses its own AWS credentials: an instance's, a pod's, or the environment's.",
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'scale',
    title: 'Scale',
    line: 'What several instances share: the store and the run history. Their cache and rate limits: Data sources, Cache.',
    sections: [
      {
        title: 'Stores',
        items: [
          {
            id: 'postgres-store',
            name: 'PostgreSQL as the store',
            logo: 'postgresql',
            line: "Where QueryAPIGate keeps its own data, in place of this server's file.",
            also: 'metadata high availability',
            doc: 'documentation/DEPLOYMENT.md',
            actions: [
              {
                type: 'setup',
                fields: [
                  {
                    env: 'QUERYAPIGATE_DATABASE_URL',
                    label: 'URL',
                    placeholder: 'postgresql://queryapigate@db.internal/queryapigate',
                    required: true,
                  },
                ],
                note: 'A new store starts empty. Before switching, run queryapigate migrate-to-postgres to copy this one into it.',
                after:
                  'A URL with a password belongs in a file: set QUERYAPIGATE_DATABASE_URL_FILE to its path instead.',
              },
            ],
          },
          {
            id: 'clickhouse-runs',
            name: 'ClickHouse run store',
            logo: 'clickhouse',
            line: 'Run history and usage, for high call rates.',
            also: 'history',
            doc: 'how-to/65-keep-runs-in-clickhouse.md',
            actions: [
              {
                type: 'setup',
                fields: [
                  {
                    env: 'QUERYAPIGATE_RUN_STORE_URL',
                    label: 'URL',
                    placeholder: 'https://queryapigate@clickhouse.internal:8443/queryapigate',
                    required: true,
                  },
                ],
                after:
                  'A URL with a password belongs in a file: set QUERYAPIGATE_RUN_STORE_URL_FILE to its path instead.',
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'monitoring',
    title: 'Monitoring',
    line: 'Where metrics, traces and the audit trail go.',
    sections: [
      {
        title: 'Metrics and traces',
        items: [
          {
            id: 'prometheus',
            name: 'Prometheus and Grafana',
            logo: 'prometheus',
            line: '/metrics, behind a token. A dashboard is included.',
            also: 'metrics dashboard',
            doc: 'how-to/35-wire-up-prometheus-and-grafana.md',
            actions: [
              {
                type: 'setup',
                fields: [
                  {
                    env: 'QUERYAPIGATE_METRICS_TOKEN',
                    label: 'Token',
                    placeholder: '',
                    secretFile: '/run/secrets/metrics_token',
                  },
                ],
                after: 'Put a token of 16 characters or more in that file, and give Prometheus the same one.',
              },
            ],
          },
          {
            id: 'opentelemetry',
            name: 'OpenTelemetry',
            logo: 'opentelemetry',
            line: 'Traces to Jaeger, Tempo, Honeycomb, Datadog: any OTLP backend.',
            also: 'jaeger tempo honeycomb datadog otlp tracing',
            doc: 'how-to/51-see-queryapigate-in-your-traces.md',
            actions: [
              {
                type: 'setup',
                fields: [
                  {
                    env: 'OTEL_EXPORTER_OTLP_ENDPOINT',
                    label: 'OTLP endpoint',
                    placeholder: 'http://otel-collector.internal:4318',
                    required: true,
                  },
                  { env: 'OTEL_SERVICE_NAME', label: 'Service name', placeholder: 'queryapigate' },
                ],
              },
            ],
          },
        ],
      },
      {
        title: 'Audit',
        items: [
          {
            id: 'siem',
            name: 'Your SIEM',
            line: 'Every audit entry, over syslog: Splunk, Elastic, Sentinel and others.',
            also: 'syslog splunk elastic sentinel audit rsyslog',
            doc: 'how-to/53-send-the-audit-log-to-your-siem.md',
            actions: [
              {
                type: 'setup',
                fields: [
                  {
                    env: 'QUERYAPIGATE_AUDIT_SYSLOG_URL',
                    label: 'Syslog server',
                    placeholder: 'tls://siem.example.com:6514',
                    required: true,
                  },
                  {
                    env: 'QUERYAPIGATE_AUDIT_SYSLOG_CA',
                    label: 'CA certificate',
                    placeholder: '/etc/queryapigate/siem-ca.pem',
                    hint: "Only for a private CA: its file, on the server. Unset, the system's are trusted.",
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
];

export const ALL_ITEMS = CATALOG.flatMap((c) => c.sections.flatMap((x) => x.items));

/** Set by server settings, rather than from the Console. */
export const needsRestart = (item: Integration) => item.actions.some((a) => a.type === 'setup');

/** The settings whose being set means an entry is set up. */
export const settingsOf = (item: Integration) =>
  item.actions.flatMap((a) => (a.type === 'setup' ? [a.fields[0]!.env] : []));

/** One line of a .env file - quoted when the value holds what a shell or Compose would read as something else. */
export function envLine(name: string, value: string) {
  return /^[\w:/.,@=+?&%~-]*$/.test(value) ? `${name}=${value}` : `${name}='${value.replace(/'/g, `'\\''`)}'`;
}

/** The lines a setup form's values make: a secret as the file it's read from, an empty value as none. */
export function envLines(fields: SetupField[], values: Record<string, string>) {
  return fields.flatMap((f) => {
    if (f.secretFile) return [envLine(`${f.env}_FILE`, f.secretFile)];
    const value = (values[f.env] ?? '').trim();
    return value ? [envLine(f.env, value)] : [];
  });
}
