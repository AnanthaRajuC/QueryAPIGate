import { Field } from '@/app/feedback';

// A JDBC connection's own fields (how-to 03): the vendor's driver - a jar on the server - and the URL it takes. Picking
// the database fills in the driver's class and shows what its URL looks like, from the vendor's documentation.

export interface JdbcValue {
  vendor: string;
  jar: string;
  driverClass: string;
  url: string;
}

export const JDBC_VENDORS = [
  {
    id: 'oracle',
    name: 'Oracle',
    jar: '/opt/jdbc/ojdbc11.jar',
    driverClass: 'oracle.jdbc.OracleDriver',
    url: 'jdbc:oracle:thin:@//db.internal:1521/ORCLPDB1',
  },
  {
    id: 'sqlserver',
    name: 'SQL Server',
    jar: '/opt/jdbc/mssql-jdbc.jar',
    driverClass: 'com.microsoft.sqlserver.jdbc.SQLServerDriver',
    url: 'jdbc:sqlserver://db.internal:1433;databaseName=sales;encrypt=true',
  },
  {
    id: 'db2',
    name: 'IBM DB2',
    jar: '/opt/jdbc/jcc.jar',
    driverClass: 'com.ibm.db2.jcc.DB2Driver',
    url: 'jdbc:db2://db.internal:50000/SALES',
  },
  {
    id: 'snowflake',
    name: 'Snowflake',
    jar: '/opt/jdbc/snowflake-jdbc.jar',
    driverClass: 'net.snowflake.client.jdbc.SnowflakeDriver',
    url: 'jdbc:snowflake://account.snowflakecomputing.com/?db=SALES&warehouse=WH',
  },
  {
    id: 'other',
    name: 'Another database',
    jar: '/opt/jdbc/driver.jar',
    driverClass: '',
    url: 'jdbc:vendor://db.internal/sales',
  },
];

const MASK = '********';

/** The vendor a saved connection's driver is. */
export const vendorOf = (driverClass: unknown) =>
  JDBC_VENDORS.find((v) => v.driverClass && v.driverClass === driverClass)?.id ?? 'other';

export function JdbcFields({
  value,
  onChange,
  saved,
}: {
  value: JdbcValue;
  onChange: (value: JdbcValue) => void;
  /** The URL as the server holds it, with a password in it masked. */
  saved?: string;
}) {
  const vendor = JDBC_VENDORS.find((v) => v.id === value.vendor)!;
  const urlHint = !saved?.includes(MASK)
    ? 'As the driver’s documentation gives it, without the password: that goes below.'
    : value.url === saved
      ? 'The password in it is hidden. Leave the URL as it is to keep it.'
      : 'To change the URL, type its password again too - or take it out, and give it below.';
  return (
    <>
      <div className="hint">
        Needs Java on the server: the <code>-h2</code> image has it. A jar the server hasn’t used before may
        need a restart.
      </div>
      <Field id="c-jdbc-vendor" label="Database">
        <select
          id="c-jdbc-vendor"
          value={value.vendor}
          onChange={(e) => {
            const next = JDBC_VENDORS.find((v) => v.id === e.target.value)!;
            onChange({ ...value, vendor: next.id, driverClass: next.driverClass });
          }}
        >
          {JDBC_VENDORS.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </Field>
      <Field id="c-jdbc-url" label="JDBC URL" hint={urlHint}>
        <input
          id="c-jdbc-url"
          placeholder={vendor.url}
          autoComplete="off"
          spellCheck={false}
          value={value.url}
          onChange={(e) => onChange({ ...value, url: e.target.value })}
        />
      </Field>
      <Field
        id="c-jdbc-jar"
        label="Driver jar"
        hint="The vendor’s JDBC driver, as a path on the server. In Docker, mount its folder."
      >
        <input
          id="c-jdbc-jar"
          placeholder={vendor.jar}
          autoComplete="off"
          spellCheck={false}
          value={value.jar}
          onChange={(e) => onChange({ ...value, jar: e.target.value })}
        />
      </Field>
      <Field id="c-jdbc-class" label="Driver class">
        <input
          id="c-jdbc-class"
          placeholder="com.vendor.jdbc.Driver"
          autoComplete="off"
          spellCheck={false}
          value={value.driverClass}
          onChange={(e) => onChange({ ...value, driverClass: e.target.value })}
        />
      </Field>
    </>
  );
}
