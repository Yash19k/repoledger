/**
 * Creates the DynamoDB table for local development (DynamoDB Local). Safe to run more than once.
 * On AWS the stack (aws/template.yaml) creates the same table; keep the two in step.
 *
 *     docker run -d -p 8000:8000 --name repoledger-dynamodb amazon/dynamodb-local
 *     DYNAMODB_ENDPOINT=http://localhost:8000 npm run init-db
 */

const {
  DynamoDBClient,
  CreateTableCommand,
  DescribeTableCommand,
  UpdateTimeToLiveCommand,
  waitUntilTableExists,
} = require("@aws-sdk/client-dynamodb");
const config = require("../src/config");

const S = (AttributeName) => ({ AttributeName, AttributeType: "S" });
const key = (hash, range) => [
  { AttributeName: hash, KeyType: "HASH" },
  { AttributeName: range, KeyType: "RANGE" },
];

const TABLE_DEFINITION = {
  AttributeDefinitions: [S("pk"), S("sk"), S("gsi1pk"), S("gsi1sk"), S("gsi2pk"), S("gsi2sk")],
  KeySchema: key("pk", "sk"),
  BillingMode: "PAY_PER_REQUEST",
  GlobalSecondaryIndexes: [
    { IndexName: "gsi1", KeySchema: key("gsi1pk", "gsi1sk"), Projection: { ProjectionType: "ALL" } },
    { IndexName: "gsi2", KeySchema: key("gsi2pk", "gsi2sk"), Projection: { ProjectionType: "ALL" } },
  ],
};

function dynamo() {
  return new DynamoDBClient({
    region: config.AWS_REGION,
    ...(config.DYNAMODB_ENDPOINT ? { endpoint: config.DYNAMODB_ENDPOINT } : {}),
  });
}

/** Create the table (and turn on expiry by the `ttl` attribute) unless it exists. */
async function migrate(tableName = config.TABLE_NAME) {
  const client = dynamo();
  try {
    try {
      await client.send(new DescribeTableCommand({ TableName: tableName }));
      return false;
    } catch (e) {
      if (e.name !== "ResourceNotFoundException") throw e;
    }
    await client.send(new CreateTableCommand({ TableName: tableName, ...TABLE_DEFINITION }));
    await waitUntilTableExists({ client, maxWaitTime: 60 }, { TableName: tableName });
    await client
      .send(new UpdateTimeToLiveCommand({ TableName: tableName, TimeToLiveSpecification: { Enabled: true, AttributeName: "ttl" } }))
      .catch(() => {}); // DynamoDB Local accepts this but never expires anything; harmless either way
    return true;
  } finally {
    client.destroy();
  }
}

module.exports = { migrate, TABLE_DEFINITION };

if (require.main === module) {
  migrate()
    .then((created) => console.log(created ? `Created table ${config.TABLE_NAME}.` : `Table ${config.TABLE_NAME} already exists.`))
    .catch((e) => {
      console.error("Table setup failed:", e.message);
      process.exitCode = 1;
    });
}
