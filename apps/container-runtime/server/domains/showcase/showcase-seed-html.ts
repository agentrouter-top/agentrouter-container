// Self-contained zero-trust interactive HTML deliverables (`deliverables/preview.html`)
// for built-in Official Showcase Seeds 2, 3, and 4.
// Strict CSP compliance: zero external network requests, zero CDN fonts/scripts,
// zero `<form action>` submissions, responsive across desktop (1440px) & mobile (390px).

export const PRODUCT_LAUNCH_HUB_PREVIEW_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AuraFlow · 互动产品发布页与实时定价计算器</title>
<style>
  :root {
    --bg: #f6f8fc;
    --surface: #ffffff;
    --ink: #0f172a;
    --muted: #475569;
    --border: #e2e8f0;
    --accent: #2563eb;
    --accent-soft: #eff6ff;
    --accent-dark: #1d4ed8;
    --ok: #059669;
    --ok-soft: #ecfdf5;
    --radius: 14px;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--ink);
    line-height: 1.55;
  }
  .wrap { max-width: 1080px; margin: 0 auto; padding: 0 20px 56px; }
  header {
    position: sticky; top: 0; z-index: 10;
    background: rgba(255,255,255,0.92); backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--border);
  }
  .nav {
    max-width: 1080px; margin: 0 auto; padding: 12px 20px;
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  .brand { font-weight: 800; font-size: 16px; display: flex; align-items: center; gap: 8px; }
  .brand-dot { width: 10px; height: 10px; border-radius: 50%; background: linear-gradient(135deg, #2563eb, #0ea5e9); }
  .nav-links { display: flex; gap: 16px; font-size: 13px; color: var(--muted); }
  .nav-links a { color: inherit; text-decoration: none; font-weight: 500; }
  .nav-links a:hover { color: var(--accent); }
  .btn {
    border: 0; border-radius: 10px; padding: 9px 16px; font-size: 13px; font-weight: 600;
    cursor: pointer; transition: transform .12s ease, background .15s ease;
  }
  .btn:active { transform: translateY(1px); }
  .btn-primary { background: var(--accent); color: #fff; }
  .btn-primary:hover { background: var(--accent-dark); }
  .btn-ghost { background: var(--surface); color: var(--ink); border: 1px solid var(--border); }
  .btn-ghost:hover { border-color: #94a3b8; }

  .hero {
    display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 28px; align-items: center;
    padding: 40px 0 28px;
  }
  @media (max-width: 820px) { .hero { grid-template-columns: 1fr; padding: 24px 0; } }
  .pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px;
    background: var(--accent-soft); color: var(--accent); font-size: 12px; font-weight: 600;
  }
  h1 { margin: 12px 0 12px; font-size: clamp(26px, 4vw, 38px); line-height: 1.2; letter-spacing: -0.02em; }
  .lead { color: var(--muted); font-size: 15px; margin: 0 0 20px; }
  .hero-actions { display: flex; gap: 10px; flex-wrap: wrap; }
  .hero-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 18px; box-shadow: 0 12px 28px -18px rgba(15,23,42,0.28);
  }
  .kpi-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-top: 12px; }
  .kpi { background: var(--bg); border-radius: 10px; padding: 10px; text-align: center; }
  .kpi strong { display: block; font-size: 18px; color: var(--accent); }
  .kpi span { font-size: 11px; color: var(--muted); }

  section { margin-top: 36px; }
  .sec-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
  h2 { margin: 0; font-size: 22px; }
  .sub { margin: 4px 0 0; color: var(--muted); font-size: 13.5px; }

  .toggle {
    display: inline-flex; background: #e2e8f0; border-radius: 10px; padding: 3px; gap: 3px;
  }
  .toggle button {
    border: 0; background: transparent; padding: 6px 12px; border-radius: 8px;
    font-size: 12.5px; font-weight: 600; color: var(--muted); cursor: pointer;
  }
  .toggle button.active { background: #fff; color: var(--ink); box-shadow: 0 1px 3px rgba(15,23,42,0.12); }

  .calc-box {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 18px 20px; display: grid; grid-template-columns: 1fr 1fr; gap: 18px; margin-bottom: 16px;
  }
  @media (max-width: 700px) { .calc-box { grid-template-columns: 1fr; } }
  .slider-label { display: flex; justify-content: space-between; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
  input[type="range"] { width: 100%; accent-color: var(--accent); cursor: pointer; }
  .rec-banner {
    grid-column: 1 / -1; background: var(--ok-soft); border: 1px solid #a7f3d0; color: #065f46;
    border-radius: 10px; padding: 10px 14px; font-size: 13px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px;
  }

  .tiers { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
  @media (max-width: 820px) { .tiers { grid-template-columns: 1fr; } }
  .tier {
    background: var(--surface); border: 1.5px solid var(--border); border-radius: var(--radius);
    padding: 18px; display: flex; flex-direction: column; position: relative; transition: border-color .15s, box-shadow .15s;
  }
  .tier.best {
    border-color: var(--accent);
    box-shadow: 0 14px 28px -18px rgba(37,99,235,0.45);
  }
  .badge {
    position: absolute; top: -11px; right: 14px; background: var(--accent); color: #fff;
    font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 999px; display: none;
  }
  .tier.best .badge { display: inline-block; }
  .price { font-size: 28px; font-weight: 800; margin: 10px 0 4px; font-variant-numeric: tabular-nums; }
  .price small { font-size: 12.5px; font-weight: 500; color: var(--muted); }
  .overage { font-size: 12px; color: var(--muted); min-height: 18px; margin-bottom: 12px; }
  .tier ul { list-style: none; padding: 0; margin: 0 0 16px; font-size: 13px; color: var(--muted); flex: 1; }
  .tier li { padding: 4px 0; }
  .tier li::before { content: "✓ "; color: var(--ok); font-weight: 700; }

  .table-wrap { overflow-x: auto; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; min-width: 560px; }
  th, td { padding: 11px 14px; text-align: left; border-bottom: 1px solid var(--border); }
  th { background: #f8fafc; font-weight: 700; }
  tr:last-child td { border-bottom: 0; }

  .faq-item {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px; margin-bottom: 10px; overflow: hidden;
  }
  .faq-q {
    width: 100%; text-align: left; background: transparent; border: 0; padding: 14px 16px;
    font-size: 14px; font-weight: 600; color: var(--ink); cursor: pointer;
    display: flex; justify-content: space-between; align-items: center;
  }
  .faq-a { padding: 0 16px 14px; font-size: 13px; color: var(--muted); display: none; }
  .faq-item.open .faq-a { display: block; }

  .lead-card {
    background: linear-gradient(135deg, #0f172a, #1e3a8a); color: #fff;
    border-radius: var(--radius); padding: 24px; display: grid; grid-template-columns: 1.1fr 0.9fr; gap: 20px; align-items: center;
  }
  @media (max-width: 760px) { .lead-card { grid-template-columns: 1fr; } }
  .lead-inputs { display: flex; gap: 8px; flex-wrap: wrap; }
  .lead-inputs input {
    flex: 1; min-width: 190px; padding: 10px 12px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.25);
    background: rgba(255,255,255,0.12); color: #fff; font-size: 13.5px;
  }
  .lead-inputs input::placeholder { color: #cbd5e1; }
  .lead-msg { margin-top: 8px; font-size: 12.5px; min-height: 18px; color: #bfdbfe; }
  .lead-msg.err { color: #fca5a5; }
  .lead-msg.ok { color: #86efac; }
</style>
</head>
<body>
<header>
  <div class="nav">
    <div class="brand"><span class="brand-dot"></span>AuraFlow Launch Hub</div>
    <nav class="nav-links">
      <a href="#pricing">实时定价计算器</a>
      <a href="#compare">能力对比</a>
      <a href="#faq">常见问题</a>
    </nav>
    <button class="btn btn-primary" id="jumpDemoBtn" type="button">预约产品演示</button>
  </div>
</header>

<div class="wrap">
  <div class="hero">
    <div>
      <span class="pill">✦ 官方可运行互动原型 · 支持一键克隆改造</span>
      <h1>把复杂计费与上线转化，浓缩进一页高转化产品发布页</h1>
      <p class="lead">内置按量 + 席位实时定价计算器、三档套餐性价比自动推荐、能力矩阵与留资校验状态机。拖动下方滑块即可实时体验报价联动。</p>
      <div class="hero-actions">
        <button class="btn btn-primary" id="jumpPricingBtn" type="button">试算我的套餐成本</button>
        <button class="btn btn-ghost" id="jumpCompareBtn" type="button">查看三档能力差异</button>
      </div>
    </div>
    <div class="hero-card">
      <div style="font-size:12px;color:var(--muted);font-weight:600;">实时测算快照</div>
      <div style="font-size:18px;font-weight:800;margin-top:4px;" id="heroRecTitle">推荐：专业创作者版</div>
      <div style="font-size:13px;color:var(--muted);margin-top:2px;" id="heroRecSub">5 席位 · 800 单位/月 · 年付立省 20%</div>
      <div class="kpi-row">
        <div class="kpi"><strong id="heroMonthly">¥103</strong><span>预估月成本</span></div>
        <div class="kpi"><strong id="heroSave">¥248</strong><span>年付年省</span></div>
        <div class="kpi"><strong>99.9%</strong><span>SLA 可用性</span></div>
      </div>
    </div>
  </div>

  <section id="pricing">
    <div class="sec-head">
      <div>
        <h2>实时定价计算器</h2>
        <p class="sub">拖动团队席位与月度用量，系统自动计算三档总价并高亮当前最优套餐。</p>
      </div>
      <div class="toggle" role="group" aria-label="计费周期">
        <button type="button" id="billMonthly">按月付费</button>
        <button type="button" id="billAnnual" class="active">按年付费（省 20%）</button>
      </div>
    </div>

    <div class="calc-box">
      <div>
        <div class="slider-label"><span>团队席位数</span><span id="seatsVal">5 席位</span></div>
        <input id="seatsRange" type="range" min="1" max="50" step="1" value="5" />
      </div>
      <div>
        <div class="slider-label"><span>月度调用 / 处理额度</span><span id="unitsVal">800 单位/月</span></div>
        <input id="unitsRange" type="range" min="50" max="5000" step="50" value="800" />
      </div>
      <div class="rec-banner">
        <span id="recSummary">当前用量下，「专业创作者版」综合月成本最低。</span>
        <strong id="recSavings">相比按月付费每年节省 ¥248</strong>
      </div>
    </div>

    <div class="tiers" id="tierCards"></div>
  </section>

  <section id="compare">
    <div class="sec-head">
      <div>
        <h2>核心能力对比矩阵</h2>
        <p class="sub">直接编辑空间内 <code>data/pricing-tiers.json</code> 即可联动改写业务档位。</p>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>能力维度</th><th>个人体验版</th><th>专业创作者版</th><th>团队协作版</th></tr>
        </thead>
        <tbody>
          <tr><td>每月内置免费额度</td><td>60 单位</td><td>600 单位</td><td>2,500 单位</td></tr>
          <tr><td>超额按量单价</td><td>不支持超额</td><td>¥0.15 / 单位</td><td>¥0.12 / 单位</td></tr>
          <tr><td>成员权限与共享额度池</td><td>单人空间</td><td>最多 5 席位</td><td>无限席位 + 角色配额</td></tr>
          <tr><td>自定义品牌样式与导出</td><td>标准导出</td><td>品牌模板复用</td><td>专属域名 + 审计日志</td></tr>
        </tbody>
      </table>
    </div>
  </section>

  <section id="faq">
    <div class="sec-head"><h2>常见问题</h2></div>
    <div class="faq-item open">
      <button class="faq-q" type="button"><span>额度超出后会不会突然中断服务？</span><span>▾</span></button>
      <div class="faq-a">专业版与团队版支持按量无缝超额计费，并可配置 80% 预警阈值与月度消费硬上限，确保关键业务不断线且成本可控。</div>
    </div>
    <div class="faq-item">
      <button class="faq-q" type="button"><span>按年付费可以中途升级到更高档位吗？</span><span>▾</span></button>
      <div class="faq-a">随时可平滑升级，系统按剩余天数自动折算差价，已沉淀的空间模板与历史项目零迁移损耗。</div>
    </div>
    <div class="faq-item">
      <button class="faq-q" type="button"><span>如何把这个发布页改成我自己的产品？</span><span>▾</span></button>
      <div class="faq-a">在当前空间直接向 AI 描述你的产品定位、主色调和计费公式，AI 会同步更新 <code>data/pricing-tiers.json</code> 与本交互页面。</div>
    </div>
  </section>

  <section id="demo">
    <div class="lead-card">
      <div>
        <h2 style="margin:0 0 6px;">预约 15 分钟定制演示</h2>
        <p style="margin:0;color:#cbd5e1;font-size:13.5px;">输入工作邮箱即可测试表单校验、提交回执与所选套餐透传状态（纯本地沙盒，不发出外网请求）。</p>
      </div>
      <div>
        <div class="lead-inputs">
          <input id="leadEmail" type="email" placeholder="name@company.com" aria-label="工作邮箱" />
          <button class="btn btn-primary" id="leadSubmit" type="button">获取演示方案</button>
        </div>
        <div class="lead-msg" id="leadMsg">当前已带入推荐套餐参数。</div>
      </div>
    </div>
  </section>
</div>

<script>
(function(){
  var TIERS = [
    { id:'starter', name:'个人体验版', monthlyBase:0, included:60, overage:0, maxSeats:1, maxUnits:60,
      highlights:['每月 60 单位免费额度','标准导出格式','个人空间云端同步'] },
    { id:'pro', name:'专业创作者版', monthlyBase:99, included:600, overage:0.15, maxSeats:10, maxUnits:2400,
      highlights:['每月 600 单位额度','高速优先处理通道','品牌样式与模板复用'] },
    { id:'team', name:'团队协作版', monthlyBase:299, included:2500, overage:0.12, maxSeats:200, maxUnits:100000,
      highlights:['多人共享额度池','成员限额与角色权限','专属 SLA 与审计日志'] }
  ];
  var annual = true;
  var seatsEl = document.getElementById('seatsRange');
  var unitsEl = document.getElementById('unitsRange');
  var cardsEl = document.getElementById('tierCards');

  function calcTier(t, seats, units, isAnnual) {
    var eligible = seats <= t.maxSeats && units <= t.maxUnits;
    var extraSeats = t.id === 'team' ? Math.max(0, seats - 5) * 18 : (t.id === 'pro' ? Math.max(0, seats - 2) * 15 : 0);
    var extraUnits = Math.max(0, units - t.included) * t.overage;
    var rawMonthly = t.monthlyBase + extraSeats + extraUnits;
    var effMonthly = isAnnual ? rawMonthly * 0.8 : rawMonthly;
    return { eligible: eligible, rawMonthly: Math.round(rawMonthly), effMonthly: Math.round(effMonthly), extraUnits: Math.round(extraUnits) };
  }

  function render() {
    var seats = Number(seatsEl.value);
    var units = Number(unitsEl.value);
    document.getElementById('seatsVal').textContent = seats + ' 席位';
    document.getElementById('unitsVal').textContent = units + ' 单位/月';

    var computed = TIERS.map(function(t){ return { tier: t, cost: calcTier(t, seats, units, annual) }; });
    var best = computed.filter(function(c){ return c.cost.eligible; }).sort(function(a,b){ return a.cost.effMonthly - b.cost.effMonthly; })[0] || computed[2];
    var annualSave = Math.round((best.cost.rawMonthly - Math.round(best.cost.rawMonthly * 0.8)) * 12);

    document.getElementById('heroRecTitle').textContent = '推荐：' + best.tier.name;
    document.getElementById('heroRecSub').textContent = seats + ' 席位 · ' + units + ' 单位/月 · ' + (annual ? '年付立省 20%' : '按月灵活计费');
    document.getElementById('heroMonthly').textContent = '¥' + best.cost.effMonthly;
    document.getElementById('heroSave').textContent = '¥' + annualSave;
    document.getElementById('recSummary').textContent = '当前配置（' + seats + ' 席位 / ' + units + ' 单位）下，「' + best.tier.name + '」综合成本最优（¥' + best.cost.effMonthly + '/月）。';
    document.getElementById('recSavings').textContent = annual ? ('年付预计全年节省 ¥' + annualSave) : ('切换年付可立省 ¥' + annualSave + '/年');

    cardsEl.innerHTML = '';
    computed.forEach(function(item){
      var t = item.tier, c = item.cost, isBest = t.id === best.tier.id;
      var card = document.createElement('div');
      card.className = 'tier' + (isBest ? ' best' : '');
      card.innerHTML =
        '<span class="badge">当前最优推荐</span>' +
        '<div style="font-size:16px;font-weight:700;">' + t.name + '</div>' +
        '<div class="price">' + (c.eligible ? ('¥' + c.effMonthly + ' <small>/月</small>') : '超出上限') + '</div>' +
        '<div class="overage">' + (c.eligible ? (c.extraUnits > 0 ? ('含超额用量约 ¥' + c.extraUnits + '/月') : '当前用量完全在套餐内') : ('需 ≤ ' + t.maxSeats + ' 席位且 ≤ ' + t.maxUnits + ' 单位')) + '</div>' +
        '<ul>' + t.highlights.map(function(h){ return '<li>' + h + '</li>'; }).join('') + '</ul>' +
        '<button type="button" class="btn ' + (isBest ? 'btn-primary' : 'btn-ghost') + '">' + (isBest ? '选择此推荐方案' : '了解该方案') + '</button>';
      card.querySelector('button').addEventListener('click', function(){
        document.getElementById('leadMsg').className = 'lead-msg';
        document.getElementById('leadMsg').textContent = '已预选「' + t.name + '」（' + seats + ' 席位 · ' + units + ' 单位/月），请输入邮箱获取报价单。';
        document.getElementById('demo').scrollIntoView({ behavior: 'smooth' });
      });
      cardsEl.appendChild(card);
    });
  }

  document.getElementById('billMonthly').addEventListener('click', function(){
    annual = false;
    this.classList.add('active');
    document.getElementById('billAnnual').classList.remove('active');
    render();
  });
  document.getElementById('billAnnual').addEventListener('click', function(){
    annual = true;
    this.classList.add('active');
    document.getElementById('billMonthly').classList.remove('active');
    render();
  });
  seatsEl.addEventListener('input', render);
  unitsEl.addEventListener('input', render);

  document.getElementById('jumpPricingBtn').addEventListener('click', function(){ document.getElementById('pricing').scrollIntoView({ behavior:'smooth' }); });
  document.getElementById('jumpCompareBtn').addEventListener('click', function(){ document.getElementById('compare').scrollIntoView({ behavior:'smooth' }); });
  document.getElementById('jumpDemoBtn').addEventListener('click', function(){ document.getElementById('demo').scrollIntoView({ behavior:'smooth' }); });

  document.querySelectorAll('.faq-q').forEach(function(btn){
    btn.addEventListener('click', function(){ btn.parentElement.classList.toggle('open'); });
  });

  document.getElementById('leadSubmit').addEventListener('click', function(){
    var email = document.getElementById('leadEmail').value.trim();
    var msg = document.getElementById('leadMsg');
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) {
      msg.className = 'lead-msg err';
      msg.textContent = '请输入有效的工作邮箱格式（例如 alex@company.com）。';
      return;
    }
    msg.className = 'lead-msg ok';
    msg.textContent = '✓ 已登记 ' + email + '（沙盒回执）：定制方案与报价测算表已准备就绪。';
  });

  render();
})();
</script>
</body>
</html>
`

export const DATA_OPS_TOOLBOX_PREVIEW_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>多维数据清洗与 KPI 异常看板工具</title>
<style>
  :root {
    --bg: #f5f7fb; --surface: #ffffff; --ink: #0f172a; --muted: #475569;
    --border: #e2e8f0; --accent: #0f766e; --accent-soft: #f0fdfa;
    --warn: #b45309; --warn-soft: #fffbeb; --danger: #be123c; --danger-soft: #fff1f2;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; background: var(--bg); color: var(--ink); line-height: 1.5; }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 20px 18px 48px; }
  .topbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }
  .topbar h1 { margin: 0; font-size: 21px; }
  .topbar p { margin: 3px 0 0; font-size: 13px; color: var(--muted); }
  .toolbar { display: flex; gap: 8px; flex-wrap: wrap; }
  .btn { border: 1px solid var(--border); background: var(--surface); color: var(--ink); border-radius: 9px; padding: 8px 13px; font-size: 12.5px; font-weight: 600; cursor: pointer; }
  .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn:hover { filter: brightness(0.97); }

  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 16px; }
  @media (max-width: 780px) { .kpis { grid-template-columns: repeat(2, 1fr); } }
  .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px; }
  .kpi .lbl { font-size: 12px; color: var(--muted); }
  .kpi .val { font-size: 23px; font-weight: 800; margin-top: 4px; font-variant-numeric: tabular-nums; }
  .kpi .sub { font-size: 11.5px; color: var(--muted); margin-top: 2px; }

  .grid { display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 14px; }
  @media (max-width: 860px) { .grid { grid-template-columns: 1fr; } }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 16px; }
  .card h2 { margin: 0 0 10px; font-size: 15px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }

  .pills { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
  .pill { border: 1px solid var(--border); background: #f8fafc; color: var(--muted); border-radius: 999px; padding: 4px 11px; font-size: 12px; font-weight: 600; cursor: pointer; }
  .pill.active { background: var(--accent); border-color: var(--accent); color: #fff; }

  .bar-row { margin-bottom: 11px; }
  .bar-head { display: flex; justify-content: space-between; font-size: 12.5px; margin-bottom: 4px; }
  .bar-track { height: 10px; border-radius: 999px; background: #e2e8f0; overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #0f766e, #14b8a6); transition: width .25s ease; }
  .bar-fill.alert { background: linear-gradient(90deg, #be123c, #f43f5e); }

  .alert-box { background: var(--danger-soft); border: 1px solid #fecdd3; color: var(--danger); border-radius: 10px; padding: 10px 12px; font-size: 12.5px; margin-bottom: 10px; }
  .ok-box { background: var(--accent-soft); border: 1px solid #99f6e4; color: #115e59; border-radius: 10px; padding: 10px 12px; font-size: 12.5px; margin-bottom: 10px; }

  textarea { width: 100%; min-height: 170px; border: 1px solid var(--border); border-radius: 10px; padding: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; line-height: 1.5; resize: vertical; }
  .table-wrap { overflow-x: auto; margin-top: 14px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; min-width: 560px; }
  th, td { padding: 9px 10px; text-align: left; border-bottom: 1px solid var(--border); font-variant-numeric: tabular-nums; }
  th { background: #f8fafc; font-weight: 700; }
  .tag-danger { display: inline-block; background: var(--danger-soft); color: var(--danger); padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 700; }
  .tag-ok { display: inline-block; background: var(--accent-soft); color: var(--accent); padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 700; }
  .summary-out { background: #0f172a; color: #e2e8f0; border-radius: 10px; padding: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; white-space: pre-wrap; margin-top: 10px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <div>
      <h1>多维数据清洗与 KPI 异常看板工具</h1>
      <p>实时 CSV 清洗（去重 / 负值拦截 / 渠道归一化）+ 转化率、AOV、7 日留存与环比异常告警</p>
    </div>
    <div class="toolbar">
      <button class="btn" id="resetSampleBtn" type="button">重置标准样例</button>
      <button class="btn" id="injectDirtyBtn" type="button">注入脏数据演示清洗</button>
      <button class="btn btn-primary" id="runAnalyzeBtn" type="button">执行清洗与分析</button>
    </div>
  </div>

  <div class="kpis">
    <div class="kpi"><div class="lbl">总营收 (CNY)</div><div class="val" id="kRev">¥0</div><div class="sub" id="kOrders">0 笔付费订单</div></div>
    <div class="kpi"><div class="lbl">注册转化率</div><div class="val" id="kSignup">0%</div><div class="sub" id="kVisits">0 总访问</div></div>
    <div class="kpi"><div class="lbl">客单价 (AOV)</div><div class="val" id="kAov">¥0</div><div class="sub" id="kPayConv">付费转化 0%</div></div>
    <div class="kpi"><div class="lbl">7 日留存率</div><div class="val" id="kRet">0%</div><div class="sub" id="kAudit">清洗剔除 0 行</div></div>
  </div>

  <div class="grid">
    <div class="card">
      <h2>
        <span>分渠道营收与异常波动监测</span>
        <label style="font-size:12px;font-weight:500;color:var(--muted);">告警阈值 &gt; <strong id="thrVal">15%</strong>
          <input id="thrSlider" type="range" min="5" max="40" step="5" value="15" style="width:90px;vertical-align:middle;" />
        </label>
      </h2>
      <div class="pills" id="channelPills"></div>
      <div id="alertArea"></div>
      <div id="barsArea"></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>渠道</th><th>访问</th><th>注册率</th><th>付费率</th><th>AOV</th><th>7日留存</th><th>营收</th><th>健康度</th></tr></thead>
          <tbody id="channelTbody"></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2><span>原始 CSV 输入与清洗日志</span><span id="cleanBadge" class="tag-ok">0 行异常</span></h2>
      <textarea id="csvInput" spellcheck="false"></textarea>
      <div style="margin-top:10px;font-size:12px;color:var(--muted);" id="cleanLog"></div>
      <div class="summary-out" id="summaryOut"></div>
    </div>
  </div>
</div>

<script>
(function(){
  var SAMPLE_CSV = [
    'date,channel,visits,signups,paid_orders,revenue_cny,d7_retained',
    '2026-12-21,organic_search,1840,230,38,11362,108',
    '2026-12-21,community_referral,920,165,34,10166,94',
    '2026-12-21,paid_social,2450,196,19,5681,51',
    '2026-12-22,organic_search,1910,242,41,12259,115',
    '2026-12-22,community_referral,980,178,37,11063,102',
    '2026-12-22,paid_social,2600,156,12,3588,31',
    '2026-12-23,organic_search,2020,258,44,13156,123',
    '2026-12-23,community_referral,1040,192,41,12259,112',
    '2026-12-23,paid_social,2710,141,10,2990,26'
  ].join('\\n');

  var DIRTY_ROWS = [
    '2026-12-23,organic_search,2020,258,44,13156,123',
    '2026-12-23,paid_social,-120,14,1,299,2',
    '2026-12-23,Community_Referral ,1050,195,42,12558,114'
  ].join('\\n');

  var csvInput = document.getElementById('csvInput');
  var thrSlider = document.getElementById('thrSlider');
  var activeChannel = 'all';
  csvInput.value = SAMPLE_CSV;

  function pct(n, d) { return d > 0 ? ((n / d) * 100).toFixed(1) + '%' : '0.0%'; }
  function cny(n) { return '¥' + Math.round(n).toLocaleString('zh-CN'); }

  function parseAndClean(raw) {
    var lines = raw.split(/\\r?\\n/).map(function(s){ return s.trim(); }).filter(Boolean);
    var seen = {};
    var rows = [];
    var dropped = [];
    for (var i = 1; i < lines.length; i++) {
      var parts = lines[i].split(',').map(function(s){ return s.trim(); });
      if (parts.length < 7) { dropped.push('第 ' + (i+1) + ' 行字段缺失'); continue; }
      var date = parts[0];
      var channel = parts[1].toLowerCase().replace(/\\s+/g, '_');
      var nums = parts.slice(2, 7).map(Number);
      if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(date) || nums.some(function(n){ return !isFinite(n) || n < 0; })) {
        dropped.push('第 ' + (i+1) + ' 行含非法日期或负值 (' + channel + ')');
        continue;
      }
      var key = date + '|' + channel;
      if (seen[key]) { dropped.push('第 ' + (i+1) + ' 行主键重复 (' + key + ')'); continue; }
      seen[key] = true;
      rows.push({ date: date, channel: channel, visits: nums[0], signups: nums[1], paid: nums[2], rev: nums[3], d7: nums[4] });
    }
    return { rows: rows, dropped: dropped };
  }

  function render() {
    var thr = Number(thrSlider.value);
    document.getElementById('thrVal').textContent = thr + '%';
    var cleaned = parseAndClean(csvInput.value);
    var allRows = cleaned.rows;
    var channels = Array.from(new Set(allRows.map(function(r){ return r.channel; }))).sort();
    if (activeChannel !== 'all' && channels.indexOf(activeChannel) === -1) activeChannel = 'all';

    var pillsEl = document.getElementById('channelPills');
    pillsEl.innerHTML = '';
    ['all'].concat(channels).forEach(function(ch){
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'pill' + (activeChannel === ch ? ' active' : '');
      b.textContent = ch === 'all' ? '全部渠道' : ch;
      b.addEventListener('click', function(){ activeChannel = ch; render(); });
      pillsEl.appendChild(b);
    });

    var filtered = activeChannel === 'all' ? allRows : allRows.filter(function(r){ return r.channel === activeChannel; });
    var tot = filtered.reduce(function(a,r){
      a.visits += r.visits; a.signups += r.signups; a.paid += r.paid; a.rev += r.rev; a.d7 += r.d7; return a;
    }, { visits:0, signups:0, paid:0, rev:0, d7:0 });

    document.getElementById('kRev').textContent = cny(tot.rev);
    document.getElementById('kOrders').textContent = tot.paid + ' 笔付费订单';
    document.getElementById('kSignup').textContent = pct(tot.signups, tot.visits);
    document.getElementById('kVisits').textContent = tot.visits.toLocaleString('zh-CN') + ' 总访问';
    document.getElementById('kAov').textContent = tot.paid > 0 ? cny(tot.rev / tot.paid) : '¥0';
    document.getElementById('kPayConv').textContent = '付费转化 ' + pct(tot.paid, tot.signups);
    document.getElementById('kRet').textContent = pct(tot.d7, tot.signups);
    document.getElementById('kAudit').textContent = '清洗剔除 ' + cleaned.dropped.length + ' 行';

    var byCh = {};
    allRows.forEach(function(r){
      if (!byCh[r.channel]) byCh[r.channel] = [];
      byCh[r.channel].push(r);
    });

    var summaries = channels.map(function(ch){
      var list = byCh[ch].slice().sort(function(a,b){ return a.date.localeCompare(b.date); });
      var s = list.reduce(function(a,r){ a.visits+=r.visits; a.signups+=r.signups; a.paid+=r.paid; a.rev+=r.rev; a.d7+=r.d7; return a; }, { visits:0, signups:0, paid:0, rev:0, d7:0 });
      var dropPct = 0;
      if (list.length >= 2) {
        var firstRate = list[0].visits > 0 ? list[0].signups / list[0].visits : 0;
        var lastRate = list[list.length - 1].visits > 0 ? list[list.length - 1].signups / list[list.length - 1].visits : 0;
        if (firstRate > 0) dropPct = ((firstRate - lastRate) / firstRate) * 100;
      }
      return { channel: ch, s: s, dropPct: dropPct, isAlert: dropPct >= thr };
    });

    var alerts = summaries.filter(function(x){ return x.isAlert; });
    var alertArea = document.getElementById('alertArea');
    alertArea.innerHTML = alerts.length
      ? alerts.map(function(a){ return '<div class="alert-box">⚠ 异常波动预警：<strong>' + a.channel + '</strong> 注册转化率较期初下滑 <strong>' + a.dropPct.toFixed(1) + '%</strong>（超过 ' + thr + '% 阈值），建议优先排查落地页素材与受众匹配度。</div>'; }).join('')
      : '<div class="ok-box">✓ 当前所有渠道转化波动均处于 ' + thr + '% 正常阈值内。</div>';

    var maxRev = Math.max.apply(null, summaries.map(function(x){ return x.s.rev; }).concat([1]));
    document.getElementById('barsArea').innerHTML = summaries.map(function(x){
      var w = Math.max(6, Math.round((x.s.rev / maxRev) * 100));
      return '<div class="bar-row"><div class="bar-head"><span><strong>' + x.channel + '</strong>' + (x.isAlert ? ' · 下滑 ' + x.dropPct.toFixed(1) + '%' : '') + '</span><span>' + cny(x.s.rev) + '</span></div><div class="bar-track"><div class="bar-fill' + (x.isAlert ? ' alert' : '') + '" style="width:' + w + '%"></div></div></div>';
    }).join('');

    document.getElementById('channelTbody').innerHTML = summaries.map(function(x){
      var s = x.s;
      return '<tr><td><strong>' + x.channel + '</strong></td><td>' + s.visits + '</td><td>' + pct(s.signups, s.visits) + '</td><td>' + pct(s.paid, s.signups) + '</td><td>' + (s.paid ? cny(s.rev/s.paid) : '¥0') + '</td><td>' + pct(s.d7, s.signups) + '</td><td>' + cny(s.rev) + '</td><td>' + (x.isAlert ? '<span class="tag-danger">下滑预警</span>' : '<span class="tag-ok">健康</span>') + '</td></tr>';
    }).join('');

    document.getElementById('cleanBadge').textContent = cleaned.dropped.length ? ('已清洗 ' + cleaned.dropped.length + ' 脏行') : ('全部 ' + allRows.length + ' 行通过校验');
    document.getElementById('cleanBadge').className = cleaned.dropped.length ? 'tag-danger' : 'tag-ok';
    document.getElementById('cleanLog').textContent = cleaned.dropped.length
      ? '清洗记录：' + cleaned.dropped.join('；')
      : '口径校验通过：无负值、无空字段、无重复主键。';

    var topCh = summaries.slice().sort(function(a,b){ return b.s.rev - a.s.rev; })[0];
    document.getElementById('summaryOut').textContent =
      '# 周度指标复盘摘要\\n' +
      '- 有效数据：' + allRows.length + ' 行（剔除异常 ' + cleaned.dropped.length + ' 行）\\n' +
      '- 合计营收：' + cny(tot.rev) + ' ｜ 注册转化 ' + pct(tot.signups, tot.visits) + ' ｜ 7日留存 ' + pct(tot.d7, tot.signups) + '\\n' +
      (topCh ? ('- 营收主力：' + topCh.channel + '（' + cny(topCh.s.rev) + '）\\n') : '') +
      (alerts.length ? ('- 重点排查：' + alerts.map(function(a){ return a.channel + '（转化下滑 ' + a.dropPct.toFixed(1) + '%）'; }).join('、')) : '- 异常告警：无');
  }

  document.getElementById('resetSampleBtn').addEventListener('click', function(){ csvInput.value = SAMPLE_CSV; activeChannel = 'all'; render(); });
  document.getElementById('injectDirtyBtn').addEventListener('click', function(){ csvInput.value = SAMPLE_CSV + '\\n' + DIRTY_ROWS; render(); });
  document.getElementById('runAnalyzeBtn').addEventListener('click', render);
  thrSlider.addEventListener('input', render);
  render();
})();
</script>
</body>
</html>
`

export const EXECUTIVE_STRATEGY_DECK_PREVIEW_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>季度经营复盘与战略汇报 Deck</title>
<style>
  :root {
    --bg: #0b1120; --panel: #111827; --slide-bg: #ffffff; --ink: #0f172a; --muted: #475569;
    --accent: #1d4ed8; --accent-soft: #eff6ff; --ok: #059669; --warn: #d97706; --border: #e2e8f0;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; background: var(--bg); color: #f8fafc; min-height: 100vh; display: flex; flex-direction: column; }
  .chrome { display: flex; justify-content: space-between; align-items: center; padding: 10px 18px; background: var(--panel); border-bottom: 1px solid #1e293b; gap: 10px; flex-wrap: wrap; }
  .chrome-title { font-size: 13.5px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
  .controls { display: flex; align-items: center; gap: 8px; }
  .btn { background: #1e293b; color: #f8fafc; border: 1px solid #334155; border-radius: 8px; padding: 6px 12px; font-size: 12.5px; font-weight: 600; cursor: pointer; }
  .btn:hover { background: #334155; }
  .btn.active { background: var(--accent); border-color: var(--accent); }
  .stage { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 18px; gap: 14px; }
  .slide {
    width: 100%; max-width: 960px; min-height: 490px; background: var(--slide-bg); color: var(--ink);
    border-radius: 16px; padding: 28px 32px; box-shadow: 0 24px 54px -20px rgba(0,0,0,0.65);
    display: none; flex-direction: column; justify-content: space-between;
  }
  .slide.active { display: flex; }
  @media (max-width: 640px) { .slide { padding: 18px; min-height: 440px; } }
  .s-kicker { font-size: 11.5px; font-weight: 700; color: var(--accent); letter-spacing: 0.06em; text-transform: uppercase; }
  .s-title { margin: 6px 0 16px; font-size: clamp(19px, 2.5vw, 24px); line-height: 1.3; font-weight: 800; }
  .s-foot { display: flex; justify-content: space-between; font-size: 11.5px; color: #94a3b8; border-top: 1px solid var(--border); padding-top: 10px; margin-top: 16px; }

  .kpi-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin: 8px 0 18px; }
  @media (max-width: 640px) { .kpi-grid { grid-template-columns: 1fr; } }
  .kpi-card { background: #f8fafc; border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
  .kpi-card .num { font-size: 30px; font-weight: 800; color: var(--accent); font-variant-numeric: tabular-nums; }
  .kpi-card .delta { display: inline-block; margin-top: 4px; background: #ecfdf5; color: var(--ok); padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 700; }
  .points { display: grid; gap: 10px; }
  .pt { background: var(--accent-soft); border-left: 4px solid var(--accent); border-radius: 8px; padding: 10px 14px; font-size: 13.5px; }

  .prog-row { margin-bottom: 14px; }
  .prog-head { display: flex; justify-content: space-between; font-size: 13px; font-weight: 600; margin-bottom: 5px; }
  .track { height: 11px; border-radius: 999px; background: #e2e8f0; overflow: hidden; }
  .fill { height: 100%; border-radius: 999px; background: var(--ok); }
  .fill.warn { background: var(--warn); }

  .matrix { position: relative; height: 260px; border: 1.5px solid #cbd5e1; border-radius: 12px; background: linear-gradient(90deg, transparent 49.8%, #cbd5e1 49.8%, #cbd5e1 50.2%, transparent 50.2%), linear-gradient(0deg, transparent 49.8%, #cbd5e1 49.8%, #cbd5e1 50.2%, transparent 50.2%), #f8fafc; }
  .m-dot { position: absolute; transform: translate(-50%, -50%); padding: 6px 11px; border-radius: 999px; font-size: 12px; font-weight: 700; cursor: pointer; border: 1.5px solid #fff; box-shadow: 0 4px 12px rgba(15,23,42,0.18); }
  .m-info { margin-top: 10px; padding: 10px 12px; background: #f1f5f9; border-radius: 10px; font-size: 13px; color: var(--muted); }

  .budget-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  @media (max-width: 700px) { .budget-grid { grid-template-columns: 1fr; } }
  .slider-row { margin-bottom: 12px; font-size: 13px; }
  .slider-row input { width: 100%; accent-color: var(--accent); }
  .roi-card { background: #0f172a; color: #fff; border-radius: 12px; padding: 18px; display: flex; flex-direction: column; justify-content: center; gap: 8px; }

  .dec-item { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px; margin-bottom: 9px; cursor: pointer; font-size: 13.5px; }
  .dec-item.checked { background: #ecfdf5; border-color: #a7f3d0; }

  .notes { width: 100%; max-width: 960px; background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 12px 16px; font-size: 12.5px; color: #cbd5e1; display: none; }
  .notes.show { display: block; }
  .thumbs { display: flex; gap: 8px; overflow-x: auto; max-width: 960px; width: 100%; padding-bottom: 4px; }
  .thumb { flex: 1; min-width: 125px; background: #1e293b; border: 1.5px solid #334155; color: #cbd5e1; border-radius: 9px; padding: 8px 10px; font-size: 11.5px; text-align: left; cursor: pointer; }
  .thumb.active { border-color: #60a5fa; background: #172554; color: #fff; }
</style>
</head>
<body>
<div class="chrome">
  <div class="chrome-title">📊 2026-Q4 经营复盘与 Q1 战略汇报 Deck</div>
  <div class="controls">
    <button class="btn" id="prevBtn" type="button">← 上一页</button>
    <span id="counter" style="font-size:12.5px;font-variant-numeric:tabular-nums;min-width:56px;text-align:center;">1 / 6</span>
    <button class="btn" id="nextBtn" type="button">下一页 →</button>
    <button class="btn" id="notesBtn" type="button">演讲备注</button>
  </div>
</div>

<div class="stage">
  <article class="slide active" data-note="开场 60 秒先抛结论：本季 ARR 达成 112%，自助分享成为第一增量，下季度聚焦海外试点与付费转化提效。">
    <div>
      <div class="s-kicker">Slide 01 · Executive Summary</div>
      <div class="s-title">核心收入环比增长 24%，自助转化成为第一增长引擎，下季聚焦海外验证与留存提效</div>
      <div class="kpi-grid">
        <div class="kpi-card"><div style="font-size:12px;color:var(--muted);">年度经常性收入 ARR</div><div class="num">¥1,340万</div><span class="delta">目标达成 111.7% · QoQ +24%</span></div>
        <div class="kpi-card"><div style="font-size:12px;color:var(--muted);">月活跃用户 MAU</div><div class="num">48,200</div><span class="delta">目标达成 107.1% · QoQ +19%</span></div>
        <div class="kpi-card"><div style="font-size:12px;color:var(--muted);">净收入留存率 NRR</div><div class="num">116%</div><span class="delta">超额 +4pt · 续费强劲</span></div>
      </div>
      <div class="points">
        <div class="pt"><strong>核心胜负手：</strong>产品内只读分享与一键克隆（Remix）贡献 68% 新增，获客成本环比下降 21%。</div>
        <div class="pt"><strong>唯一短板：</strong>自助付费转化率 5.8%（目标 6.5%），根因在首日试算引导与试用额度门槛。</div>
        <div class="pt"><strong>本期决策：</strong>批准 ¥340 万下季度预算，并明确海外首站 4 周阶段性止损线。</div>
      </div>
    </div>
    <div class="s-foot"><span>数据源：data/quarter-kpis.json</span><span>P01 / 06</span></div>
  </article>

  <article class="slide" data-note="重点强调 4 项北极星指标中 3 项绿灯超额，把讨论聚焦在唯一的黄灯项：自助付费转化率。">
    <div>
      <div class="s-kicker">Slide 02 · Goal Attainment</div>
      <div class="s-title">4 项北极星指标中 3 项超额达标，自助付费转化成为下季度首要突破口</div>
      <div class="prog-row"><div class="prog-head"><span>ARR 年度经常性收入（实际 ¥1,340万 / 目标 ¥1,200万）</span><span style="color:var(--ok);">111.7% · 绿灯</span></div><div class="track"><div class="fill" style="width:100%;"></div></div></div>
      <div class="prog-row"><div class="prog-head"><span>MAU 月活跃用户（实际 48,200 / 目标 45,000）</span><span style="color:var(--ok);">107.1% · 绿灯</span></div><div class="track"><div class="fill" style="width:100%;"></div></div></div>
      <div class="prog-row"><div class="prog-head"><span>NRR 净收入留存率（实际 116% / 目标 112%）</span><span style="color:var(--ok);">103.6% · 绿灯</span></div><div class="track"><div class="fill" style="width:100%;"></div></div></div>
      <div class="prog-row"><div class="prog-head"><span>自助付费转化率（实际 5.8% / 目标 6.5%）</span><span style="color:var(--warn);">89.2% · 重点改进</span></div><div class="track"><div class="fill warn" style="width:89%;"></div></div></div>
    </div>
    <div class="s-foot"><span>红绿灯口径：≥100% 绿灯 / 85-99% 黄灯</span><span>P02 / 06</span></div>
  </article>

  <article class="slide" data-note="自然搜索与作品分享合占 68%，说明作品广场和预览体验是最高 ROI 增长杠杆。">
    <div>
      <div class="s-kicker">Slide 03 · Growth Attribution</div>
      <div class="s-title">自然口碑与作品分享贡献 68% 新增，付费投放需收窄高价值细分人群</div>
      <div class="prog-row"><div class="prog-head"><span>自然口碑与搜索（Organic）</span><span>42% · 7日留存 47%</span></div><div class="track"><div class="fill" style="width:84%;background:#1d4ed8;"></div></div></div>
      <div class="prog-row"><div class="prog-head"><span>产品内作品分享与 Remix 克隆</span><span>26% · 7日留存 58%</span></div><div class="track"><div class="fill" style="width:52%;background:#0f766e;"></div></div></div>
      <div class="prog-row"><div class="prog-head"><span>开发者社区与案例内容</span><span>18% · 7日留存 44%</span></div><div class="track"><div class="fill" style="width:36%;background:#6366f1;"></div></div></div>
      <div class="prog-row"><div class="prog-head"><span>付费信息流投放（需优化）</span><span>14% · 7日留存 19%</span></div><div class="track"><div class="fill warn" style="width:28%;"></div></div></div>
    </div>
    <div class="s-foot"><span>数据周期：2026-Q4 全季度归因</span><span>P03 / 06</span></div>
  </article>

  <article class="slide" data-note="点击矩阵中的不同竞品节点，向管理层说明我们“既能开箱试玩、又能深度交付”的右上角卡位优势。">
    <div>
      <div class="s-kicker">Slide 04 · Competitive Positioning</div>
      <div class="s-title">竞争格局 2×2 能力矩阵：以「可运行交付 + 一键克隆」占据右上角高地</div>
      <div class="matrix">
        <div style="position:absolute;top:8px;left:12px;font-size:11px;color:#64748b;">↑ 上手极快</div>
        <div style="position:absolute;bottom:8px;right:12px;font-size:11px;color:#64748b;">交付深度强 →</div>
        <button type="button" class="m-dot" data-desc="我们（右上角）：支持作品在线预览、一键克隆到空间并由 AI 持续演进到真实代码与交付物。" style="left:78%;top:22%;background:#1d4ed8;color:#fff;">★ 我们</button>
        <button type="button" class="m-dot" data-desc="通用对话工具（左上角）：上手快，但缺少持久项目空间、版本化交付物与在线预览闭环。" style="left:26%;top:26%;background:#e2e8f0;color:#0f172a;">通用聊天工具</button>
        <button type="button" class="m-dot" data-desc="传统外包 / 咨询工具（右下角）：交付深，但启动周期长、无法自助试玩与即时复刻。" style="left:74%;top:76%;background:#e2e8f0;color:#0f172a;">传统专业软件</button>
        <button type="button" class="m-dot" data-desc="静态模板库（左下角）：只有静态文件下载，缺少运行沙盒和 AI 协同改造能力。" style="left:28%;top:72%;background:#e2e8f0;color:#0f172a;">静态模板站</button>
      </div>
      <div class="m-info" id="matrixInfo">点击上方矩阵中的任意节点查看竞争壁垒分析。</div>
    </div>
    <div class="s-foot"><span>交互提示：点击节点切换解读</span><span>P04 / 06</span></div>
  </article>

  <article class="slide" data-note="现场可拖动三条预算滑块，与 CFO/管理层即时模拟不同资源配比下的预计增量 ARR 与 ROI。">
    <div>
      <div class="s-kicker">Slide 05 · Q2 Strategic Bets &amp; Budget Simulator</div>
      <div class="s-title">下季度三大战略战役预算测算（拖动滑块即时模拟 ROI）</div>
      <div class="budget-grid">
        <div>
          <div class="slider-row"><div class="prog-head"><span>产品与研发升级</span><strong id="bProdVal">¥180万</strong></div><input id="bProd" type="range" min="100" max="280" step="10" value="180" /></div>
          <div class="slider-row"><div class="prog-head"><span>自助增长与作品生态</span><strong id="bGrowVal">¥95万</strong></div><input id="bGrow" type="range" min="40" max="180" step="5" value="95" /></div>
          <div class="slider-row"><div class="prog-head"><span>海外首站试点</span><strong id="bIntlVal">¥65万</strong></div><input id="bIntl" type="range" min="20" max="140" step="5" value="65" /></div>
        </div>
        <div class="roi-card">
          <div style="font-size:12px;color:#94a3b8;">预计总投入预算</div>
          <div style="font-size:28px;font-weight:800;" id="bTotal">¥340万</div>
          <div style="font-size:12px;color:#94a3b8;margin-top:6px;">预计季度增量 ARR / 投入产出比</div>
          <div style="font-size:22px;font-weight:800;color:#34d399;" id="bRoi">+¥824万 · ROI 2.42x</div>
          <div style="font-size:12px;color:#cbd5e1;" id="bHint">结构均衡：研发保障留存底盘，作品生态拉动低成本获客。</div>
        </div>
      </div>
    </div>
    <div class="s-foot"><span>互动模拟模型：实时联动</span><span>P05 / 06</span></div>
  </article>

  <article class="slide" data-note="结尾收口到 3 项需要今天拍板的事项，可直接勾选记录会议确认态。">
    <div>
      <div class="s-kicker">Slide 06 · 90-Day Roadmap &amp; Decisions</div>
      <div class="s-title">90 天行动路线图与需管理层现场拍板的 3 项决策</div>
      <div id="decisionList">
        <label class="dec-item"><input type="checkbox" checked /><span><strong>决策 1（预算批准）：</strong>确认下季度 ¥340 万三战役预算分配，预留 10% 机动缓冲。</span></label>
        <label class="dec-item"><input type="checkbox" /><span><strong>决策 2（转化攻坚）：</strong>第 1–4 周优先上线作品一键克隆 + 实时预览体验，目标把自助付费转化率拉升至 6.8%。</span></label>
        <label class="dec-item"><input type="checkbox" /><span><strong>决策 3（海外止损线）：</strong>海外试点以第 4 周付费留存 ≥ 35% 作为追加投入门槛，不达标则收敛聚焦国内大客。</span></label>
      </div>
      <div style="font-size:13px;color:var(--muted);margin-top:8px;" id="decStatus">当前已勾选 1 / 3 项管理层确认事项。</div>
    </div>
    <div class="s-foot"><span>键盘 ← / → 切换页面 · 点击勾选决策</span><span>P06 / 06</span></div>
  </article>

  <div class="notes" id="notesBox"></div>
  <div class="thumbs" id="thumbs"></div>
</div>

<script>
(function(){
  var slides = Array.prototype.slice.call(document.querySelectorAll('.slide'));
  var thumbsEl = document.getElementById('thumbs');
  var notesBox = document.getElementById('notesBox');
  var idx = 0;
  var showNotes = false;
  var labels = ['01 执行摘要','02 目标达成','03 增长归因','04 竞争矩阵','05 预算模拟','06 拍板清单'];

  labels.forEach(function(lbl, i){
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'thumb' + (i === 0 ? ' active' : '');
    b.textContent = lbl;
    b.addEventListener('click', function(){ go(i); });
    thumbsEl.appendChild(b);
  });

  function go(next) {
    idx = (next + slides.length) % slides.length;
    slides.forEach(function(s, i){ s.classList.toggle('active', i === idx); });
    Array.prototype.slice.call(thumbsEl.children).forEach(function(t, i){ t.classList.toggle('active', i === idx); });
    document.getElementById('counter').textContent = (idx + 1) + ' / ' + slides.length;
    notesBox.textContent = '演讲备注（P0' + (idx + 1) + '）：' + (slides[idx].getAttribute('data-note') || '');
  }

  document.getElementById('prevBtn').addEventListener('click', function(){ go(idx - 1); });
  document.getElementById('nextBtn').addEventListener('click', function(){ go(idx + 1); });
  document.getElementById('notesBtn').addEventListener('click', function(){
    showNotes = !showNotes;
    this.classList.toggle('active', showNotes);
    notesBox.classList.toggle('show', showNotes);
  });
  document.addEventListener('keydown', function(e){
    if (e.key === 'ArrowRight' || e.key === 'PageDown') go(idx + 1);
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') go(idx - 1);
  });

  document.querySelectorAll('.m-dot').forEach(function(dot){
    dot.addEventListener('click', function(){
      document.getElementById('matrixInfo').textContent = dot.getAttribute('data-desc') || '';
    });
  });

  function updateBudget() {
    var p = Number(document.getElementById('bProd').value);
    var g = Number(document.getElementById('bGrow').value);
    var intl = Number(document.getElementById('bIntl').value);
    var total = p + g + intl;
    var arr = Math.round(p * 2.25 + g * 2.85 + intl * 2.28);
    var roi = (arr / total).toFixed(2);
    document.getElementById('bProdVal').textContent = '¥' + p + '万';
    document.getElementById('bGrowVal').textContent = '¥' + g + '万';
    document.getElementById('bIntlVal').textContent = '¥' + intl + '万';
    document.getElementById('bTotal').textContent = '¥' + total + '万';
    document.getElementById('bRoi').textContent = '+¥' + arr + '万 · ROI ' + roi + 'x';
  }
  ['bProd','bGrow','bIntl'].forEach(function(id){ document.getElementById(id).addEventListener('input', updateBudget); });

  function updateDecs() {
    var items = document.querySelectorAll('#decisionList .dec-item');
    var done = 0;
    items.forEach(function(el){
      var checked = el.querySelector('input').checked;
      el.classList.toggle('checked', checked);
      if (checked) done++;
    });
    document.getElementById('decStatus').textContent = '当前已勾选 ' + done + ' / ' + items.length + ' 项管理层确认事项。';
  }
  document.querySelectorAll('#decisionList input').forEach(function(inp){ inp.addEventListener('change', updateDecs); });

  go(0);
  updateBudget();
  updateDecs();
})();
</script>
</body>
</html>
`
