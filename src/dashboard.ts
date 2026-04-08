/**
 * UniWire — Real-Time Dashboard
 *
 * Built-in web dashboard served from the HTTP control plane.
 * Shows live query stream, backend topology, circuit breaker
 * states, connection pool stats, and audit trail.
 *
 * This is the game-changer: browse to localhost:9090 and see
 * everything happening inside your proxy — no Grafana required.
 */

export function renderDashboardHTML(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>UniWire Dashboard</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      --bg: #0a0e1a;
      --bg-card: rgba(15, 20, 40, 0.8);
      --bg-card-hover: rgba(20, 28, 55, 0.9);
      --border: rgba(99, 179, 237, 0.08);
      --text: #e2e8f0;
      --text-muted: #64748b;
      --accent: #4f8fff;
      --green: #10b981;
      --red: #ef4444;
      --yellow: #f59e0b;
      --purple: #a855f7;
      --cyan: #22d3ee;
    }
    body {
      font-family: 'Inter', -apple-system, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.6;
      min-height: 100vh;
    }
    /* Header */
    .header {
      padding: 16px 32px;
      background: rgba(10, 14, 26, 0.95);
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      backdrop-filter: blur(20px);
      position: sticky;
      top: 0;
      z-index: 100;
    }
    .logo {
      font-size: 1.3rem;
      font-weight: 800;
      background: linear-gradient(135deg, #4f8fff, #a855f7, #ec4899);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .logo span { font-weight: 400; }
    .header-status {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 0.82rem;
      color: var(--green);
    }
    .pulse {
      width: 8px; height: 8px;
      background: var(--green);
      border-radius: 50%;
      animation: pulse 2s ease-in-out infinite;
    }
    @keyframes pulse {
      0%, 100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.4); }
      50% { box-shadow: 0 0 0 8px rgba(16, 185, 129, 0); }
    }
    /* Layout */
    .dashboard {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr 1fr;
      gap: 16px;
      padding: 24px 32px;
    }
    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 20px;
      backdrop-filter: blur(8px);
      transition: all 0.3s;
    }
    .card:hover {
      border-color: rgba(79,143,255,0.15);
      box-shadow: 0 4px 24px rgba(0,0,0,0.2);
    }
    .card-title {
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 1.5px;
      color: var(--text-muted);
      margin-bottom: 8px;
      font-weight: 600;
    }
    .card-value {
      font-size: 2.2rem;
      font-weight: 800;
      background: linear-gradient(135deg, #4f8fff, #22d3ee);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .card-sub {
      font-size: 0.78rem;
      color: var(--text-muted);
      margin-top: 4px;
    }
    /* Full-width sections */
    .section {
      grid-column: 1 / -1;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px;
      backdrop-filter: blur(8px);
    }
    .section-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 16px;
    }
    .section-title {
      font-size: 1rem;
      font-weight: 700;
    }
    .badge {
      font-size: 0.7rem;
      padding: 3px 10px;
      border-radius: 100px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .badge-green { background: rgba(16,185,129,0.1); color: var(--green); border: 1px solid rgba(16,185,129,0.2); }
    .badge-red { background: rgba(239,68,68,0.1); color: var(--red); border: 1px solid rgba(239,68,68,0.2); }
    .badge-yellow { background: rgba(245,158,11,0.1); color: var(--yellow); border: 1px solid rgba(245,158,11,0.2); }
    .badge-blue { background: rgba(79,143,255,0.1); color: var(--accent); border: 1px solid rgba(79,143,255,0.2); }
    /* Backend grid */
    .backend-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
      gap: 12px;
    }
    .backend-item {
      padding: 16px;
      background: rgba(0,0,0,0.2);
      border-radius: 12px;
      border: 1px solid rgba(255,255,255,0.03);
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .backend-icon {
      font-size: 1.5rem;
    }
    .backend-info h4 { font-size: 0.88rem; font-weight: 600; }
    .backend-info p { font-size: 0.72rem; color: var(--text-muted); }
    /* Audit stream */
    .audit-stream {
      max-height: 340px;
      overflow-y: auto;
      font-family: 'JetBrains Mono', monospace;
      font-size: 0.76rem;
    }
    .audit-stream::-webkit-scrollbar { width: 4px; }
    .audit-stream::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.08); border-radius: 2px; }
    .audit-row {
      display: grid;
      grid-template-columns: 140px 80px 100px 100px 1fr 80px 70px;
      gap: 8px;
      padding: 8px 12px;
      border-bottom: 1px solid rgba(255,255,255,0.02);
      align-items: center;
      animation: slideIn 0.3s ease;
    }
    .audit-row:hover { background: rgba(255,255,255,0.02); }
    @keyframes slideIn {
      from { opacity: 0; transform: translateX(-10px); }
      to { opacity: 1; transform: translateX(0); }
    }
    .audit-header {
      color: var(--text-muted);
      font-weight: 600;
      font-size: 0.68rem;
      text-transform: uppercase;
      letter-spacing: 1px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 8px;
      margin-bottom: 4px;
    }
    .audit-query { color: var(--cyan); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .audit-time { color: var(--text-muted); }
    .outcome-success { color: var(--green); }
    .outcome-denied, .outcome-error { color: var(--red); }
    .outcome-timeout { color: var(--yellow); }
    /* Metrics chart */
    .metrics-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
      gap: 10px;
    }
    .metric-mini {
      padding: 14px;
      background: rgba(0,0,0,0.2);
      border-radius: 10px;
      border: 1px solid rgba(255,255,255,0.03);
    }
    .metric-mini .label { font-size: 0.68rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: 1px; }
    .metric-mini .value { font-size: 1.4rem; font-weight: 700; margin-top: 4px; }
    .metric-mini .value.green { color: var(--green); }
    .metric-mini .value.blue { color: var(--accent); }
    .metric-mini .value.purple { color: var(--purple); }
    .metric-mini .value.red { color: var(--red); }
    .metric-mini .value.yellow { color: var(--yellow); }
    .metric-mini .value.cyan { color: var(--cyan); }
    /* Half-width sections */
    .half-grid {
      grid-column: 1 / -1;
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
    }
    .half-section {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px;
    }
    @media (max-width: 900px) {
      .dashboard { grid-template-columns: 1fr 1fr; }
      .audit-row { grid-template-columns: 1fr 1fr 1fr; }
      .half-grid { grid-template-columns: 1fr; }
    }
    @media (max-width: 600px) {
      .dashboard { grid-template-columns: 1fr; padding: 16px; }
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="logo">Uni<span>Wire</span> Dashboard</div>
    <div class="header-status">
      <div class="pulse"></div>
      <span id="statusText">Connecting...</span>
    </div>
  </div>

  <div class="dashboard">
    <!-- Stats Cards -->
    <div class="card">
      <div class="card-title">Active Connections</div>
      <div class="card-value" id="statConnections">—</div>
      <div class="card-sub" id="statConnectionsSub">loading...</div>
    </div>
    <div class="card">
      <div class="card-title">Queries / sec</div>
      <div class="card-value" id="statQps">—</div>
      <div class="card-sub" id="statQpsSub">loading...</div>
    </div>
    <div class="card">
      <div class="card-title">Cache Hit Rate</div>
      <div class="card-value" id="statCache">—</div>
      <div class="card-sub" id="statCacheSub">loading...</div>
    </div>
    <div class="card">
      <div class="card-title">Uptime</div>
      <div class="card-value" id="statUptime">—</div>
      <div class="card-sub" id="statUptimeSub">loading...</div>
    </div>

    <!-- Backends -->
    <div class="section">
      <div class="section-header">
        <div class="section-title">🔌 Backend Topology</div>
        <span class="badge badge-green" id="backendsStatus">—</span>
      </div>
      <div class="backend-grid" id="backendsGrid">
        <div class="backend-item"><span class="backend-icon">⏳</span><div class="backend-info"><h4>Loading...</h4></div></div>
      </div>
    </div>

    <!-- Metrics -->
    <div class="section">
      <div class="section-header">
        <div class="section-title">📊 Live Metrics</div>
        <span class="badge badge-blue">Prometheus</span>
      </div>
      <div class="metrics-grid" id="metricsGrid"></div>
    </div>

    <!-- Two columns: Audit + Cache/Rate -->
    <div class="half-grid">
      <div class="half-section">
        <div class="section-header">
          <div class="section-title">📋 Query Audit Trail</div>
          <span class="badge badge-blue" id="auditCount">0 queries</span>
        </div>
        <div class="audit-row audit-header">
          <span>Time</span><span>User</span><span>Backend</span><span>Operation</span><span>Query</span><span>Latency</span><span>Status</span>
        </div>
        <div class="audit-stream" id="auditStream">
          <div style="padding: 20px; text-align: center; color: var(--text-muted);">Waiting for queries...</div>
        </div>
      </div>
      <div class="half-section">
        <div class="section-header">
          <div class="section-title">🛡️ Security & Performance</div>
        </div>
        <div class="metrics-grid" id="securityGrid"></div>
      </div>
    </div>
  </div>

  <script>
    const API_BASE = window.location.origin;
    let lastQueriesTotal = 0;
    let lastPollTime = Date.now();

    async function fetchJSON(path) {
      try {
        const res = await fetch(API_BASE + path);
        return await res.json();
      } catch { return null; }
    }

    async function fetchText(path) {
      try {
        const res = await fetch(API_BASE + path);
        return await res.text();
      } catch { return ''; }
    }

    function formatUptime(seconds) {
      if (seconds < 60) return seconds + 's';
      if (seconds < 3600) return Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's';
      const h = Math.floor(seconds / 3600);
      const m = Math.floor((seconds % 3600) / 60);
      return h + 'h ' + m + 'm';
    }

    const backendIcons = {
      sqlite: '📦', mongodb: '🍃', redis: '🔴', mysql: '🐬', postgresql: '🐘'
    };

    const circuitBadge = {
      CLOSED: '<span class="badge badge-green">Closed</span>',
      OPEN: '<span class="badge badge-red">Open</span>',
      HALF_OPEN: '<span class="badge badge-yellow">Half-Open</span>'
    };

    function parsePrometheus(text) {
      const metrics = {};
      for (const line of text.split('\\n')) {
        if (line.startsWith('#') || !line.trim()) continue;
        const match = line.match(/^([a-z_]+)\\s+([0-9.e+-]+)/);
        if (match) metrics[match[1]] = parseFloat(match[2]);
      }
      return metrics;
    }

    async function poll() {
      const [health, backends, connections, metricsText, audit] = await Promise.all([
        fetchJSON('/healthz'),
        fetchJSON('/backends'),
        fetchJSON('/connections'),
        fetchText('/metrics'),
        fetchJSON('/audit'),
      ]);

      const m = parsePrometheus(metricsText || '');

      // Status
      if (health) {
        document.getElementById('statusText').textContent = 'Live — Port ' + (health.port || '5433');
        document.getElementById('statUptime').textContent = formatUptime(health.uptime_seconds || 0);
        document.getElementById('statUptimeSub').textContent = health.draining ? 'DRAINING' : 'healthy';
      }

      // Connections
      if (connections) {
        document.getElementById('statConnections').textContent = connections.active || 0;
        document.getElementById('statConnectionsSub').textContent = 'PG wire connections';
      }

      // QPS
      const currentQueries = m.uniwire_queries_total || 0;
      const now = Date.now();
      const elapsed = (now - lastPollTime) / 1000;
      const qps = elapsed > 0 ? ((currentQueries - lastQueriesTotal) / elapsed).toFixed(1) : '0';
      lastQueriesTotal = currentQueries;
      lastPollTime = now;
      document.getElementById('statQps').textContent = qps;
      document.getElementById('statQpsSub').textContent = Math.round(currentQueries) + ' total queries';

      // Cache
      const cacheHits = m.uniwire_cache_hits_total || 0;
      const cacheMisses = m.uniwire_cache_misses_total || 0;
      const cacheTotal = cacheHits + cacheMisses;
      const hitRate = cacheTotal > 0 ? ((cacheHits / cacheTotal) * 100).toFixed(1) : '0.0';
      document.getElementById('statCache').textContent = hitRate + '%';
      document.getElementById('statCacheSub').textContent = cacheHits + ' hits / ' + cacheMisses + ' misses';

      // Backends
      if (backends) {
        document.getElementById('backendsStatus').textContent = backends.connected + '/' + backends.total + ' connected';
        document.getElementById('backendsGrid').innerHTML = backends.backends.map(b => \`
          <div class="backend-item">
            <span class="backend-icon">\${backendIcons[b.type] || '🔌'}</span>
            <div class="backend-info">
              <h4>\${b.name}</h4>
              <p>\${b.type} · \${b.connected ? '🟢 connected' : '🔴 disconnected'}</p>
              <p>\${circuitBadge[b.circuitState] || ''} \${b.circuitTrips > 0 ? '· ' + b.circuitTrips + ' trips' : ''}</p>
            </div>
          </div>
        \`).join('');
      }

      // Metrics grid
      const metricsGrid = document.getElementById('metricsGrid');
      metricsGrid.innerHTML = [
        { label: 'Queries Total', value: Math.round(m.uniwire_queries_total || 0), color: 'blue' },
        { label: 'Query Errors', value: Math.round(m.uniwire_queries_error_total || 0), color: 'red' },
        { label: 'Backend Queries', value: Math.round(m.uniwire_backend_query_total || 0), color: 'cyan' },
        { label: 'Backend Errors', value: Math.round(m.uniwire_backend_error_total || 0), color: 'red' },
        { label: 'Bytes Received', value: Math.round((m.uniwire_bytes_received_total || 0) / 1024) + 'K', color: 'purple' },
        { label: 'Bytes Sent', value: Math.round((m.uniwire_bytes_sent_total || 0) / 1024) + 'K', color: 'purple' },
        { label: 'Parse Success', value: Math.round(m.uniwire_parse_success_total || 0), color: 'green' },
        { label: 'Parse Failures', value: Math.round(m.uniwire_parse_fail_total || 0), color: 'yellow' },
        { label: 'Heap Memory', value: Math.round((m.process_heap_bytes || 0) / 1048576) + 'MB', color: 'cyan' },
        { label: 'Process Uptime', value: formatUptime(Math.round(m.process_uptime_seconds || 0)), color: 'green' },
      ].map(m => \`
        <div class="metric-mini">
          <div class="label">\${m.label}</div>
          <div class="value \${m.color}">\${m.value}</div>
        </div>
      \`).join('');

      // Security grid
      const secGrid = document.getElementById('securityGrid');
      secGrid.innerHTML = [
        { label: 'Auth Success', value: Math.round(m.uniwire_auth_success_total || 0), color: 'green' },
        { label: 'Auth Failures', value: Math.round(m.uniwire_auth_fail_total || 0), color: 'red' },
        { label: 'RBAC Denied', value: Math.round(m.uniwire_rbac_denied_total || 0), color: 'yellow' },
        { label: 'Circuit Trips', value: Math.round(m.uniwire_circuit_trips_total || 0), color: 'red' },
        { label: 'Query Timeouts', value: Math.round(m.uniwire_query_timeouts_total || 0), color: 'yellow' },
        { label: 'Rate Limited', value: Math.round(m.uniwire_rate_limited_total || 0), color: 'red' },
      ].map(m => \`
        <div class="metric-mini">
          <div class="label">\${m.label}</div>
          <div class="value \${m.color}">\${m.value}</div>
        </div>
      \`).join('');

      // Audit trail
      if (audit && audit.entries && audit.entries.length > 0) {
        document.getElementById('auditCount').textContent = audit.total + ' queries';
        const stream = document.getElementById('auditStream');
        stream.innerHTML = audit.entries.slice(0, 30).map(e => \`
          <div class="audit-row">
            <span class="audit-time">\${new Date(e.timestamp).toLocaleTimeString()}</span>
            <span>\${e.user}</span>
            <span>\${e.backend}</span>
            <span>\${e.operation}</span>
            <span class="audit-query" title="\${e.query}">\${e.query}</span>
            <span>\${e.latencyMs}ms</span>
            <span class="outcome-\${e.outcome}">\${e.outcome}</span>
          </div>
        \`).join('');
      }
    }

    // Poll every 2 seconds
    poll();
    setInterval(poll, 2000);
  </script>
</body>
</html>`;
}
