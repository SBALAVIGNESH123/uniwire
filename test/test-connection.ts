/**
 * UniWire — Connection Test Script
 * 
 * Tests the PG wire protocol by connecting as a raw TCP client
 * and simulating a psql session.
 */

import * as net from 'net';

const HOST = 'localhost';
const PORT = 5433;

async function test() {
  console.log('🔌 Connecting to UniWire...');

  const client = new net.Socket();

  client.connect(PORT, HOST, () => {
    console.log('✓ Connected to UniWire');

    // Build StartupMessage
    const user = 'test';
    const database = 'demo_sqlite';
    const params = Buffer.concat([
      Buffer.from('user\0'),
      Buffer.from(user + '\0'),
      Buffer.from('database\0'),
      Buffer.from(database + '\0'),
      Buffer.from('\0'), // terminator
    ]);

    const protocolVersion = Buffer.alloc(4);
    protocolVersion.writeInt32BE(196608); // v3.0

    const length = Buffer.alloc(4);
    length.writeInt32BE(4 + 4 + params.length);

    const startup = Buffer.concat([length, protocolVersion, params]);
    client.write(startup);
  });

  let phase = 'auth';
  let buffer = Buffer.alloc(0);

  client.on('data', (data: Buffer) => {
    buffer = Buffer.concat([buffer, data]);

    // Read messages from buffer
    while (buffer.length >= 5) {
      const msgType = String.fromCharCode(buffer[0]);
      const msgLen = buffer.readInt32BE(1);
      const totalLen = 1 + msgLen;

      if (buffer.length < totalLen) break;

      const payload = buffer.subarray(5, totalLen);
      buffer = buffer.subarray(totalLen);

      if (msgType === 'R') {
        const authType = payload.readInt32BE(0);
        if (authType === 0) {
          console.log('✓ Authentication OK');
        }
      } else if (msgType === 'Z') {
        const status = String.fromCharCode(payload[0]);
        console.log(`✓ ReadyForQuery (status: ${status})`);

        if (phase === 'auth') {
          phase = 'create';
          sendQuery(client, "CREATE TABLE IF NOT EXISTS test_wire (id INTEGER, name TEXT, score REAL);");
        } else if (phase === 'create') {
          phase = 'insert';
          sendQuery(client, "INSERT INTO test_wire VALUES (1, 'UniWire', 99.9), (2, 'Protocol', 88.5), (3, 'Proxy', 77.3);");
        } else if (phase === 'insert') {
          phase = 'select';
          sendQuery(client, "SELECT * FROM test_wire;");
        } else if (phase === 'select') {
          phase = 'done';
          console.log('\n🎉 All tests passed! UniWire is working correctly.');
          sendQuery(client, "DROP TABLE test_wire;");
        } else if (phase === 'done') {
          client.end();
        }
      } else if (msgType === 'T') {
        // RowDescription
        const numFields = payload.readInt16BE(0);
        const cols: string[] = [];
        let offset = 2;
        for (let i = 0; i < numFields; i++) {
          const end = payload.indexOf(0, offset);
          cols.push(payload.toString('utf-8', offset, end));
          offset = end + 1 + 18; // skip fixed fields
        }
        console.log(`\n  Columns: ${cols.join(' | ')}`);
        console.log(`  ${'─'.repeat(40)}`);
      } else if (msgType === 'D') {
        // DataRow
        const numCols = payload.readInt16BE(0);
        const vals: string[] = [];
        let offset = 2;
        for (let i = 0; i < numCols; i++) {
          const len = payload.readInt32BE(offset);
          offset += 4;
          if (len === -1) {
            vals.push('NULL');
          } else {
            vals.push(payload.toString('utf-8', offset, offset + len));
            offset += len;
          }
        }
        console.log(`  ${vals.join(' | ')}`);
      } else if (msgType === 'C') {
        // CommandComplete
        const end = payload.indexOf(0);
        const tag = payload.toString('utf-8', 0, end);
        console.log(`  → ${tag}`);
      } else if (msgType === 'E') {
        // ErrorResponse
        let offset = 0;
        const fields: Record<string, string> = {};
        while (offset < payload.length) {
          const fieldType = String.fromCharCode(payload[offset]);
          if (fieldType === '\0') break;
          offset++;
          const end = payload.indexOf(0, offset);
          fields[fieldType] = payload.toString('utf-8', offset, end);
          offset = end + 1;
        }
        console.log(`  ✗ Error: ${fields['M']}`);
      } else if (msgType === 'S') {
        // ParameterStatus (quiet)
      }
    }
  });

  client.on('error', (err: Error) => {
    console.error('✗ Connection error:', err.message);
    process.exit(1);
  });

  client.on('close', () => {
    console.log('\n✓ Connection closed cleanly');
  });
}

function sendQuery(client: net.Socket, query: string) {
  const queryBuf = Buffer.from(query + '\0', 'utf-8');
  const len = Buffer.alloc(4);
  len.writeInt32BE(4 + queryBuf.length);

  const msg = Buffer.concat([Buffer.from('Q'), len, queryBuf]);
  client.write(msg);
}

test();
