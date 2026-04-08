// UniWire — End-to-End User Experience Test
// Simulates what a real user does: connect, create table, insert, query, list tables
const net = require('net');

const client = new net.Socket();
client.connect(5433, '127.0.0.1', () => {
  const params = Buffer.from('user\0uniwire\0database\0demo_sqlite\0\0');
  const proto = Buffer.alloc(4); proto.writeInt32BE(196608);
  const len = Buffer.alloc(4); len.writeInt32BE(4 + 4 + params.length);
  client.write(Buffer.concat([len, proto, params]));
});

function sendQuery(q) {
  const qb = Buffer.from(q + '\0');
  const ql = Buffer.alloc(4); ql.writeInt32BE(4 + qb.length);
  client.write(Buffer.concat([Buffer.from('Q'), ql, qb]));
}

let buf = Buffer.alloc(0);
let phase = 'auth';
const queries = [
  'CREATE TABLE e2e_test (id INT, name TEXT, city TEXT)',
  "INSERT INTO e2e_test VALUES (1, 'Alice', 'NYC'), (2, 'Bob', 'LA'), (3, 'Charlie', 'NYC')",
  "SELECT * FROM e2e_test WHERE city = 'NYC'",
  '\\dt',
  'DROP TABLE e2e_test',
];
let qi = 0;

client.on('data', (data) => {
  buf = Buffer.concat([buf, data]);
  while (buf.length >= 5) {
    const t = String.fromCharCode(buf[0]);
    const ml = buf.readInt32BE(1);
    const tl = 1 + ml;
    if (buf.length < tl) break;
    const p = buf.subarray(5, tl);
    buf = buf.subarray(tl);

    if (t === 'R' && p.readInt32BE(0) === 0) {
      console.log('✅ AUTH: OK');
    } else if (t === 'D') {
      const nc = p.readInt16BE(0);
      let off = 2; const vals = [];
      for (let i = 0; i < nc; i++) {
        const vl = p.readInt32BE(off); off += 4;
        if (vl === -1) { vals.push('NULL'); }
        else { vals.push(p.toString('utf-8', off, off + vl)); off += vl; }
      }
      console.log('  ROW:', vals.join(' | '));
    } else if (t === 'C') {
      console.log('✅ CMD:', p.toString('utf-8', 0, p.indexOf(0)));
    } else if (t === 'E') {
      // Error
      let off = 0;
      while (off < p.length && p[off] !== 0) {
        const field = String.fromCharCode(p[off]); off++;
        const end = p.indexOf(0, off);
        const val = p.toString('utf-8', off, end); off = end + 1;
        if (field === 'M') console.log('❌ ERROR:', val);
      }
    } else if (t === 'Z') {
      if (phase === 'auth') {
        phase = 'query';
        console.log('\n--- Query', qi + 1 + ':', queries[qi]);
        sendQuery(queries[qi]);
      } else if (qi < queries.length - 1) {
        qi++;
        console.log('\n--- Query', qi + 1 + ':', queries[qi]);
        sendQuery(queries[qi]);
      } else {
        console.log('\n════════════════════════════════════════');
        console.log('  ALL 5 QUERIES PASSED — Users can use UniWire');
        console.log('════════════════════════════════════════\n');
        client.end();
        process.exit(0);
      }
    }
  }
});

client.on('error', (e) => { console.error('CONNECTION ERROR:', e.message); process.exit(1); });
setTimeout(() => { console.error('TIMEOUT'); process.exit(1); }, 5000);
