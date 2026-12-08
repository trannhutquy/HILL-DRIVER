/* Hill Driver — Bản đồ giá quanh tôi + Vùng phụ thu đặc biệt.
 *
 * 1) TÀI XẾ (tab "Bản đồ"): các vòng tròn đồng tâm quanh VỊ TRÍ HIỆN TẠI, mỗi vòng ghi bán kính,
 *    cước nếu đi tới đó và giá/km của đoạn đó. Người dùng di chuyển -> vòng tròn di chuyển theo.
 *    Các vùng phụ thu do ADMIN đặt cũng hiện trên bản đồ.
 * 2) ADMIN (tab "Vùng phụ thu"): chạm bản đồ để tạo vùng tròn, hoặc chạm dọc một con đường để tạo
 *    vùng theo đường (đi theo đường thật nhờ OSRM). Đặt tên + tiền phụ thu, lưu lên hệ thống.
 *
 * Dùng các biến toàn cục có sẵn của index.html: map, lastTrip, lastMapRes, routeLine, originMarker,
 * destMarker, currentUser, addBaseTiles_, HDLib, google.script.run.
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------- tiện ích
  function gs(fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    return new Promise(function (resolve, reject) {
      google.script.run.withSuccessHandler(resolve).withFailureHandler(reject)[fn].apply(null, args);
    });
  }
  function money(n) { return Math.round(Number(n) || 0).toLocaleString('vi-VN') + 'đ'; }
  function kmText(k) { return (Math.round(k * 10) / 10).toString().replace('.', ',') + ' km'; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function mPerPx(map) {
    var lat = map.getCenter().lat;
    return 156543.03392 * Math.cos(lat * Math.PI / 180) / Math.pow(2, map.getZoom());
  }
  function distM(a, b) { // đường chim bay, mét
    var R = 6371000, rad = Math.PI / 180;
    var dLat = (b[0] - a[0]) * rad, dLng = (b[1] - a[1]) * rad;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  var CSS_ID = 'hd-radar-css';
  function injectCss() {
    if (document.getElementById(CSS_ID)) return;
    var st = document.createElement('style');
    st.id = CSS_ID;
    st.textContent =
      '.pr-lbl{transform:translate(-50%,-100%);margin-top:-2px;display:flex;flex-direction:column;align-items:center;line-height:1.15;' +
      'background:rgba(255,255,255,.95);border:2px solid #B71C1C;border-radius:10px;padding:2px 7px;white-space:nowrap;' +
      'font:700 11.5px "Plus Jakarta Sans","Segoe UI",Arial,sans-serif;color:#18212D;box-shadow:0 2px 6px rgba(0,0,0,.18);pointer-events:none}' +
      '.pr-lbl span{font-weight:800;font-size:12px;color:#B71C1C}.pr-lbl i{font-style:normal;font-weight:600;font-size:10px;color:#5b6573}' +
      'body.dark .pr-lbl{background:rgba(14,19,48,.94);color:#E8EAED;border-color:#EF5350}body.dark .pr-lbl span{color:#FF8A80}body.dark .pr-lbl i{color:#aab4c8}' +
      '.pr-me{position:relative;width:18px;height:18px}.pr-me b{position:absolute;inset:3px;border-radius:50%;background:#2563EB;border:2px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.25)}' +
      '.pr-me span{position:absolute;inset:0;border-radius:50%;background:rgba(37,99,235,.35);animation:prPulse 1.8s ease-out infinite}' +
      '@keyframes prPulse{0%{transform:scale(.6);opacity:.9}100%{transform:scale(2.6);opacity:0}}' +
      '.pr-zone-tip{background:#F57C00;color:#fff;border:none;border-radius:8px;font:700 11px "Plus Jakarta Sans",Arial,sans-serif;padding:2px 6px;box-shadow:0 1px 4px rgba(0,0,0,.3)}' +
      '.pr-zone-tip:before{display:none}' +
      '.pr-follow{background:#fff;border:2px solid rgba(0,0,0,.25);border-radius:8px;width:34px;height:34px;font-size:18px;line-height:30px;text-align:center;cursor:pointer;color:#2563EB}' +
      '.pr-follow.off{color:#777}' +
      '.az-bar{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}.az-bar button{width:auto;padding:9px 14px;font-size:13.5px;border-radius:12px}' +
      '.az-bar .on{outline:3px solid rgba(245,124,0,.5)}' +
      '#adminZonesMap{height:380px;border-radius:14px;overflow:hidden;margin:6px 0}' +
      '.az-edit{border:1px solid rgba(120,130,150,.35);border-radius:14px;padding:12px;margin:10px 0}' +
      '.az-edit label{display:block;font-size:12.5px;margin:8px 0 3px}.az-edit input[type=text],.az-edit input[type=number]{width:100%}' +
      '.az-list{margin:8px 0}.az-item{display:flex;justify-content:space-between;gap:8px;padding:9px 10px;border-radius:10px;border:1px solid rgba(120,130,150,.3);margin:5px 0;cursor:pointer;font-size:13.5px}' +
      '.az-item.sel{border-color:#F57C00;background:rgba(245,124,0,.10)}.az-item.off{opacity:.55}';
    document.head.appendChild(st);
  }

  // ---------------------------------------------------------------- tính cước phía máy (khớp server)
  function tieredFare(km, tiers) {
    var remaining = km, prev = 0, total = 0;
    for (var i = 0; i < tiers.length && remaining > 1e-7; i++) {
      var t = tiers[i];
      var cap = (t.toKm === null || t.toKm === undefined) ? remaining : Math.max(0, Math.min(remaining, t.toKm - prev));
      if (cap <= 0) { if (t.toKm !== null && t.toKm !== undefined) prev = t.toKm; continue; }
      total += cap * t.price;
      remaining -= cap;
      if (t.toKm !== null && t.toKm !== undefined) prev = t.toKm;
    }
    return Math.round(total);
  }
  function bandInfo(km, tiers) { // { idx, price } của mốc giá chứa đoạn kết thúc tại km
    var prev = 0;
    for (var i = 0; i < tiers.length; i++) {
      var t = tiers[i];
      if (t.toKm === null || t.toKm === undefined || km <= t.toKm + 1e-9) return { idx: i, price: t.price };
      prev = t.toKm;
    }
    return { idx: tiers.length - 1, price: tiers.length ? tiers[tiers.length - 1].price : 0 };
  }

  // ---------------------------------------------------------------- lớp vùng phụ thu (dùng chung)
  function zoneColor(z) { return z.enabled === false ? '#78909C' : '#F57C00'; }
  function lineWeight(map, widthM) { return Math.max(5, (widthM * 2) / mPerPx(map)); }
  function zoneLabel(z) { return (z.name ? z.name + ' ' : '') + '+' + money(z.amount); }
  function makeZoneLayer(map, z, opts) {
    opts = opts || {};
    var col = opts.selected ? '#D84315' : zoneColor(z);
    var layer;
    if (z.type === 'line') {
      layer = L.polyline(z.points, { color: col, weight: lineWeight(map, z.widthM || 80), opacity: 0.55, lineCap: 'round', lineJoin: 'round', interactive: !!opts.interactive });
      layer._hdWidthM = z.widthM || 80;
    } else {
      layer = L.circle([z.lat, z.lng], { radius: z.radiusM || 300, color: col, weight: opts.selected ? 3 : 2, fillColor: col, fillOpacity: 0.22, interactive: !!opts.interactive });
    }
    if (opts.label !== false) layer.bindTooltip(zoneLabel(z), { permanent: true, direction: 'center', className: 'pr-zone-tip' });
    return layer;
  }
  function refreshLineWeights(map, group) {
    if (!group) return;
    group.eachLayer(function (l) { if (l._hdWidthM) l.setStyle({ weight: lineWeight(map, l._hdWidthM) }); });
  }

  // ================================================================ 1) BẢN ĐỒ GIÁ QUANH TÔI (tài xế)
  var D = {
    active: false, watchId: null, me: null, follow: true, meMarker: null, accCircle: null,
    ringGroup: null, zoneGroup: null, data: null, dataAt: 0, loading: null, ready: false, followBtn: null
  };
  var RADII_BASE = [1, 2, 3, 5, 7, 10, 15, 20, 30, 50];
  var RING_COLORS = ['#2E7D32', '#7CB342', '#F9A825', '#EF6C00', '#C62828', '#6A1B9A'];

  function setNote(text) {
    var el = document.getElementById('prNote');
    if (!el) {
      var mapEl = document.getElementById('map');
      if (!mapEl || !mapEl.parentNode) return;
      el = document.createElement('div');
      el.id = 'prNote';
      el.className = 'hint';
      el.style.marginTop = '8px';
      mapEl.parentNode.insertBefore(el, mapEl.nextSibling);
    }
    el.textContent = text || '';
  }
  var NOTE_DEFAULT = 'Vòng tròn tính theo đường chim bay quanh vị trí của bạn; cước thực tế tính theo quãng đường đi đường bộ (thường dài hơn), chưa gồm phụ thu.';

  function loadData(force) {
    if (!force && D.data && Date.now() - D.dataAt < 2 * 60 * 1000) return Promise.resolve(D.data);
    if (D.loading) return D.loading;
    var uname = (typeof currentUser !== 'undefined' && currentUser) ? currentUser.username : '';
    D.loading = Promise.all([
      gs('getPriceTiers', uname).catch(function () { return null; }),
      gs('getShortTripFlatConfig').catch(function () { return null; }),
      gs('getSpecialZones').catch(function () { return null; })
    ]).then(function (r) {
      var tiers = Array.isArray(r[0]) && r[0].length ? r[0] : [{ toKm: null, price: 15000 }];
      D.data = { tiers: tiers, flat: r[1] || { enabled: false }, zones: (r[2] && r[2].zones) || [] };
      D.dataAt = Date.now();
      D.loading = null;
      return D.data;
    }, function (e) { D.loading = null; throw e; });
    return D.loading;
  }

  function fareAt(km, data) {
    if (data.flat && data.flat.enabled && km < data.flat.minKm) return data.flat.price;
    return tieredFare(km, data.tiers);
  }

  function radiiList(data) {
    var set = {}, list = [], boundary = {};
    RADII_BASE.forEach(function (r) { set[r] = true; });
    data.tiers.forEach(function (t) {
      if (t.toKm !== null && t.toKm !== undefined && t.toKm > 0 && t.toKm <= 60) {
        var v = Math.round(t.toKm * 10) / 10; set[v] = true; boundary[v] = true;
      }
    });
    Object.keys(set).forEach(function (k) { list.push({ km: Number(k), boundary: !!boundary[Number(k)] }); });
    list.sort(function (a, b) { return a.km - b.km; });
    return list;
  }

  // Chọn vị trí đặt nhãn TRÊN vòng tròn (nằm phía trong vòng, ưu tiên phía dưới), luôn nằm trong màn hình
  // và không đè lên nhãn khác. Kéo/zoom bản đồ thì nhãn tự dời tới chỗ còn nhìn thấy.
  var LBL_W = 78, LBL_H = 40;
  function pickLabelPoint(c, rp, size, placed) {
    var offs = [0];
    for (var d = 10; d <= 180; d += 10) { offs.push(d); offs.push(-d); }
    for (var i = 0; i < offs.length; i++) {
      var phi = offs[i] * Math.PI / 180;
      var x = c.x + rp * Math.sin(phi), y = c.y + rp * Math.cos(phi); // phi=0: ngay phía dưới tâm
      var box = { x1: x - LBL_W / 2, x2: x + LBL_W / 2, y1: y - LBL_H, y2: y };
      if (box.x1 < 4 || box.x2 > size.x - 4 || box.y1 < 4 || box.y2 > size.y - 4) continue;
      var clash = false;
      for (var j = 0; j < placed.length; j++) {
        var p = placed[j];
        if (box.x1 < p.x2 + 4 && box.x2 > p.x1 - 4 && box.y1 < p.y2 + 4 && box.y2 > p.y1 - 4) { clash = true; break; }
      }
      if (!clash) return { x: x, y: y, box: box };
    }
    return null;
  }

  function renderRings() {
    if (!D.ready || !D.me || !D.data || typeof map === 'undefined' || !map) return;
    if (D.ringGroup) { map.removeLayer(D.ringGroup); D.ringGroup = null; }
    var group = L.layerGroup();
    var size = map.getSize();
    var mpp = mPerPx(map);
    var minPx = 36, maxPx = Math.max(size.x, size.y) * 0.9;
    var cands = radiiList(D.data).filter(function (c) {
      var px = c.km * 1000 / mpp; return px >= minPx && px <= maxPx;
    });
    var SPACING = 46; // đủ chỗ cho 1 nhãn nằm giữa 2 vòng liên tiếp
    var kept = [];
    cands.forEach(function (c) {
      var px = c.km * 1000 / mpp;
      if (c.boundary) {
        while (kept.length && !kept[kept.length - 1].boundary && px - kept[kept.length - 1].px < SPACING) kept.pop();
        kept.push({ c: c, px: px, boundary: true });
      } else if (!kept.length || px - kept[kept.length - 1].px >= SPACING) {
        kept.push({ c: c, px: px, boundary: false });
      }
    });
    var n = kept.length;
    if (!n) { D.ringGroup = null; return; }

    // Tô màu ĐỎ: tâm luôn đậm nhất (~62%), mỗi vòng ngoài chỉ chồng thêm 1 lớp mỏng -> càng xa tâm càng nhạt.
    // Thêm vòng (km) mới sau này cũng tự nhạt dần, không cần chỉnh màu.
    var perRing = 1 - Math.pow(1 - 0.62, 1 / n);
    for (var i = n - 1; i >= 0; i--) { // vẽ vòng ngoài trước, vòng trong chồng lên
      var t = n > 1 ? i / (n - 1) : 0;
      L.circle(D.me, {
        radius: kept[i].c.km * 1000, color: '#B71C1C', opacity: 0.95 - 0.55 * t, weight: 1.8,
        fillColor: '#B71C1C', fillOpacity: perRing, interactive: false
      }).addTo(group);
    }

    // Nhãn chữ nằm TRONG vòng (phía dưới), luôn trong màn hình
    var centerPt = map.latLngToContainerPoint(D.me);
    var placed = [];
    for (var k = 0; k < n; k++) {
      var km = kept[k].c.km, band = bandInfo(km, D.data.tiers);
      var pt = pickLabelPoint(centerPt, kept[k].px, size, placed);
      if (!pt) continue;
      placed.push(pt.box);
      var flat = D.data.flat && D.data.flat.enabled && km < D.data.flat.minKm;
      var sub = flat ? 'đồng giá' : ('+' + money(band.price) + '/km');
      var html = '<div class="pr-lbl"><b>' + esc(kmText(km)) + '</b><span>' + money(fareAt(km, D.data)) + '</span><i>' + esc(sub) + '</i></div>';
      L.marker(map.containerPointToLatLng(L.point(pt.x, pt.y)), {
        interactive: false, keyboard: false,
        icon: L.divIcon({ className: '', html: html, iconSize: [0, 0] })
      }).addTo(group);
    }
    group.addTo(map);
    D.ringGroup = group;
    // Phóng to quá (mọi vòng nằm ngoài màn hình) -> nhắc người dùng thu nhỏ để thấy giá
    setNote(placed.length ? NOTE_DEFAULT : 'Bản đồ đang phóng quá gần nên chưa thấy vòng giá — hãy thu nhỏ bản đồ.');
  }

  function renderZones() {
    if (!D.ready || !D.data || typeof map === 'undefined' || !map) return;
    if (D.zoneGroup) { map.removeLayer(D.zoneGroup); D.zoneGroup = null; }
    var group = L.layerGroup();
    (D.data.zones || []).forEach(function (z) {
      if (z.enabled === false || !(z.amount > 0)) return;
      makeZoneLayer(map, z, { interactive: false }).addTo(group);
    });
    group.addTo(map);
    D.zoneGroup = group;
  }

  function onPosition(pos) {
    var p = [pos.coords.latitude, pos.coords.longitude];
    var first = !D.me;
    if (D.me && distM(D.me, p) < 8) return; // chưa di chuyển đáng kể
    D.me = p;
    try { if (typeof myLocationForSuggest !== 'undefined') myLocationForSuggest = { lat: p[0], lng: p[1] }; } catch (e) {}
    if (!D.ready) return;
    if (!D.meMarker) {
      D.meMarker = L.marker(p, { interactive: false, keyboard: false, zIndexOffset: 1000, icon: L.divIcon({ className: '', html: '<div class="pr-me"><span></span><b></b></div>', iconSize: [18, 18], iconAnchor: [9, 9] }) }).addTo(map);
    } else {
      D.meMarker.setLatLng(p);
    }
    if (first) {
      var hasTrip = typeof lastTrip !== 'undefined' && lastTrip;
      D.follow = !hasTrip;
      if (!hasTrip) map.setView(p, 13);
      updateFollowBtn();
    } else if (D.follow) {
      map.panTo(p, { animate: true });
    }
    renderRings();
  }
  function onPositionError(err) {
    var msg = (err && err.code === 1)
      ? 'Chưa có quyền định vị. Hãy cho phép truy cập vị trí cho trang này để xem vòng giá quanh bạn.'
      : 'Chưa lấy được vị trí hiện tại, đang thử lại...';
    setNote(msg);
  }
  function updateFollowBtn() {
    if (D.followBtn) D.followBtn.classList.toggle('off', !D.follow);
  }

  function ensureMap() {
    return HDLib.leaflet().then(function () {
      if (typeof map === 'undefined' || !map) {
        map = L.map('map');
        addBaseTiles_(map, 19);
        map.setView(D.me || [10.7769, 106.7009], 13);
      }
      if (!D.ready) {
        D.ready = true;
        map.on('moveend', function () { renderRings(); });
        map.on('zoomend', function () { refreshLineWeights(map, D.zoneGroup); });
        map.on('dragstart', function () { D.follow = false; updateFollowBtn(); });
        var Ctl = L.Control.extend({
          options: { position: 'bottomright' },
          onAdd: function () {
            var b = L.DomUtil.create('div', 'pr-follow');
            b.innerHTML = '&#9678;';
            b.title = 'Về vị trí của tôi';
            L.DomEvent.disableClickPropagation(b);
            L.DomEvent.on(b, 'click', function () {
              D.follow = true; updateFollowBtn();
              if (D.me) map.setView(D.me, Math.max(map.getZoom(), 13));
            });
            D.followBtn = b;
            return b;
          }
        });
        map.addControl(new Ctl());
      }
    });
  }

  function startRadar() {
    D.active = true;
    var mapEl = document.getElementById('map');
    var ph = document.getElementById('mapPlaceholder');
    injectCss();
    if (ph) ph.classList.add('hidden');
    if (mapEl) mapEl.classList.remove('hidden');
    ensureMap().then(function () {
      if (!D.active) return;
      // Không còn chuyến nào đang chờ chốt -> xoá tuyến đường cũ khỏi bản đồ
      if (typeof lastTrip !== 'undefined' && !lastTrip) {
        try {
          if (routeLine) { map.removeLayer(routeLine); routeLine = null; }
          if (originMarker) { map.removeLayer(originMarker); originMarker = null; }
          if (destMarker) { map.removeLayer(destMarker); destMarker = null; }
        } catch (e) {}
      }
      setTimeout(function () { map.invalidateSize(); renderRings(); }, 120);
      setNote(NOTE_DEFAULT);
      loadData(false).then(function () { renderZones(); renderRings(); })
        .catch(function () { setNote('Không tải được bảng giá để vẽ vòng giá. Kiểm tra mạng rồi mở lại tab Bản đồ.'); });
      if (D.me) {
        var m = D.me; D.me = null; // ép vẽ lại marker + vòng tại vị trí đã biết
        onPosition({ coords: { latitude: m[0], longitude: m[1] } });
      }
      if (D.watchId === null && navigator.geolocation) {
        D.watchId = navigator.geolocation.watchPosition(onPosition, onPositionError,
          { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
      } else if (!navigator.geolocation) {
        setNote('Thiết bị không hỗ trợ định vị.');
      }
    }).catch(function () {
      var ph2 = document.getElementById('mapPlaceholder');
      if (ph2) { ph2.innerHTML = 'Không tải được bản đồ.<br>Kiểm tra dữ liệu di động/WiFi rồi mở lại tab Bản đồ.'; ph2.classList.remove('hidden'); }
      if (mapEl) mapEl.classList.add('hidden');
    });
  }
  function stopRadar() {
    D.active = false;
    if (D.watchId !== null && navigator.geolocation) { navigator.geolocation.clearWatch(D.watchId); D.watchId = null; }
  }

  // ================================================================ 2) ADMIN: VÙNG PHỤ THU
  var A = {
    inited: false, map: null, zones: [], sel: null, mode: 'idle', waypoints: [], linePts: [],
    group: null, preview: null, wpGroup: null, segs: [], pending: 0, centerMarker: null, dirty: false, busy: false, root: null
  };
  function newId() { return 'z' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function selectedZone() {
    for (var i = 0; i < A.zones.length; i++) if (A.zones[i].id === A.sel) return A.zones[i];
    return null;
  }
  function azStatus(text, bad) {
    var el = document.getElementById('azStatus');
    if (!el) return;
    el.textContent = text || '';
    el.style.color = bad ? '#C62828' : '';
  }

  function buildAdminUi() {
    A.root = document.getElementById('adminZonesRoot');
    if (!A.root || A.root.getAttribute('data-ready')) return;
    A.root.setAttribute('data-ready', '1');
    A.root.innerHTML =
      '<div class="hint" style="margin-top:0">Phụ thu áp dụng cho chuyến có <b>điểm đón hoặc điểm đến nằm trong vùng</b> (chỉ vùng đó, không ảnh hưởng nơi khác). ' +
      'Bấm <b>Vùng tròn</b> rồi chạm bản đồ để đặt tâm, hoặc <b>Theo đường</b> rồi chạm lần lượt các điểm dọc con đường (hệ thống tự bám theo đường thật), bấm <b>Hoàn tất</b>. ' +
      'Chạm vào một vùng có sẵn để sửa.</div>' +
      '<div class="az-bar">' +
        '<button type="button" id="azBtnCircle">+ Vùng tròn</button>' +
        '<button type="button" id="azBtnLine">+ Theo đường</button>' +
        '<button type="button" id="azBtnDone" class="hidden">Hoàn tất đường</button>' +
        '<button type="button" id="azBtnUndo" class="hidden secondary-btn">Bỏ điểm cuối</button>' +
        '<button type="button" id="azBtnCancel" class="hidden secondary-btn">Huỷ</button>' +
        '<button type="button" id="azBtnLoc" class="secondary-btn">Vị trí của tôi</button>' +
      '</div>' +
      '<div id="azModeHint" class="hint" style="margin:0 0 6px"></div>' +
      '<div id="adminZonesMap"></div>' +
      '<div id="azEdit"></div>' +
      '<div class="az-list" id="azList"></div>' +
      '<button type="button" id="azBtnSave">Lưu tất cả lên hệ thống</button>' +
      '<div id="azStatus" style="font-size:13px;margin-top:8px"></div>';
    document.getElementById('azBtnCircle').onclick = function () { setMode(A.mode === 'circle' ? 'idle' : 'circle'); };
    document.getElementById('azBtnLine').onclick = function () { setMode(A.mode === 'line' ? 'idle' : 'line'); };
    document.getElementById('azBtnDone').onclick = finishLine;
    document.getElementById('azBtnUndo').onclick = undoPoint;
    document.getElementById('azBtnCancel').onclick = function () { setMode('idle'); };
    document.getElementById('azBtnLoc').onclick = function () {
      if (!navigator.geolocation) return;
      navigator.geolocation.getCurrentPosition(function (p) { A.map.setView([p.coords.latitude, p.coords.longitude], 15); }, function () { azStatus('Không lấy được vị trí.', true); });
    };
    document.getElementById('azBtnSave').onclick = saveAll;
  }

  function setMode(mode) {
    A.mode = mode;
    A.waypoints = []; A.linePts = []; A.segs = []; A.pending = 0;
    if (A.preview) { A.map.removeLayer(A.preview); A.preview = null; }
    if (A.wpGroup) { A.map.removeLayer(A.wpGroup); A.wpGroup = null; }
    var hints = {
      idle: '',
      circle: 'Chạm vào bản đồ để đặt TÂM của vùng tròn.',
      line: 'Chạm lần lượt các điểm dọc con đường cần phụ thu (ít nhất 2 điểm). Xong thì bấm "Hoàn tất đường".'
    };
    document.getElementById('azModeHint').textContent = hints[mode] || '';
    document.getElementById('azBtnCircle').classList.toggle('on', mode === 'circle');
    document.getElementById('azBtnLine').classList.toggle('on', mode === 'line');
    document.getElementById('azBtnDone').classList.toggle('hidden', mode !== 'line');
    document.getElementById('azBtnUndo').classList.toggle('hidden', mode !== 'line');
    document.getElementById('azBtnCancel').classList.toggle('hidden', mode === 'idle');
    A.map.getContainer().style.cursor = mode === 'idle' ? '' : 'crosshair';
  }

  function drawPreview() {
    if (A.preview) { A.map.removeLayer(A.preview); A.preview = null; }
    if (A.wpGroup) { A.map.removeLayer(A.wpGroup); A.wpGroup = null; }
    if (!A.waypoints.length) return;
    A.wpGroup = L.layerGroup().addTo(A.map);
    A.waypoints.forEach(function (w) { L.circleMarker(w, { radius: 6, color: '#fff', weight: 2, fillColor: '#D84315', fillOpacity: 1 }).addTo(A.wpGroup); });
    if (A.linePts.length > 1) A.preview = L.polyline(A.linePts, { color: '#D84315', weight: 6, opacity: 0.7 }).addTo(A.map);
  }

  // Nối điểm mới vào đường: lấy đường đi thật từ OSRM; lỗi thì nối thẳng
  function rebuildLine() {
    var pts = A.waypoints.length ? [A.waypoints[0]] : [];
    for (var i = 1; i < A.waypoints.length; i++) pts = pts.concat(A.segs[i] || [A.waypoints[i]]);
    A.linePts = pts;
  }
  function addWaypoint(latlng) {
    var p = [latlng.lat, latlng.lng];
    var idx = A.waypoints.length;
    A.waypoints.push(p);
    A.segs[idx] = [p]; // tạm nối thẳng, có đường thật thì thay
    rebuildLine(); drawPreview();
    if (idx === 0) return;
    var prev = A.waypoints[idx - 1];
    var url = 'https://router.project-osrm.org/route/v1/driving/' + prev[1] + ',' + prev[0] + ';' + p[1] + ',' + p[0] + '?overview=full&geometries=geojson';
    var ctrl = ('AbortController' in window) ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 8000) : null;
    A.pending++;
    azStatus('Đang bám theo đường...');
    fetch(url, { signal: ctrl ? ctrl.signal : undefined, credentials: 'omit' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
      .then(function (j) {
        var coords = j && j.routes && j.routes[0] && j.routes[0].geometry && j.routes[0].geometry.coordinates;
        if (!coords || coords.length < 2) throw new Error('empty');
        if (A.waypoints[idx] !== p) return; // điểm này đã bị bỏ
        A.segs[idx] = coords.slice(1).map(function (c) { return [c[1], c[0]]; });
        azStatus('');
      })
      .catch(function () { azStatus('Không bám được đường, nối thẳng điểm này.', true); })
      .then(function () {
        if (timer) clearTimeout(timer);
        A.pending = Math.max(0, A.pending - 1);
        rebuildLine(); drawPreview();
      });
  }
  function undoPoint() {
    if (!A.waypoints.length) return;
    A.waypoints.pop(); A.segs.pop();
    rebuildLine(); drawPreview();
  }  function decimate(pts, max) {
    if (pts.length <= max) return pts;
    var out = [], step = (pts.length - 1) / (max - 1);
    for (var i = 0; i < max; i++) out.push(pts[Math.round(i * step)]);
    return out;
  }
  function round5(p) { return [Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5]; }
  function finishLine() {
    if (A.pending > 0) { azStatus('Đang bám theo đường, đợi một chút rồi bấm lại.', true); return; }
    if (A.waypoints.length < 2 || A.linePts.length < 2) { azStatus('Cần ít nhất 2 điểm để tạo vùng theo đường.', true); return; }
    var z = { id: newId(), name: 'Đường mới', type: 'line', points: decimate(A.linePts, 50).map(round5), widthM: 60, amount: 10000, enabled: true };
    A.zones.push(z); A.dirty = true;
    setMode('idle'); selectZone(z.id); azStatus('Đã thêm vùng theo đường — nhớ đặt tên, tiền phụ thu rồi bấm "Lưu tất cả".');
  }
  function addCircle(latlng) {
    var z = { id: newId(), name: 'Vùng mới', type: 'circle', lat: Math.round(latlng.lat * 1e6) / 1e6, lng: Math.round(latlng.lng * 1e6) / 1e6, radiusM: 300, amount: 10000, enabled: true };
    A.zones.push(z); A.dirty = true;
    setMode('idle'); selectZone(z.id); azStatus('Đã thêm vùng tròn — nhớ đặt tên, tiền phụ thu rồi bấm "Lưu tất cả".');
  }

  function redrawZones() {
    if (!A.map) return;
    if (A.group) { A.map.removeLayer(A.group); A.group = null; }
    if (A.centerMarker) { A.map.removeLayer(A.centerMarker); A.centerMarker = null; }
    var group = L.layerGroup();
    A.zones.forEach(function (z) {
      var layer = makeZoneLayer(A.map, z, { interactive: true, selected: z.id === A.sel });
      layer.on('click', function (e) {
        if (A.mode !== 'idle') return;
        L.DomEvent.stopPropagation(e);
        selectZone(z.id);
      });
      layer.addTo(group);
    });
    group.addTo(A.map);
    A.group = group;
    var s = selectedZone();
    if (s && s.type === 'circle') {
      A.centerMarker = L.marker([s.lat, s.lng], { draggable: true, zIndexOffset: 800 }).addTo(A.map);
      A.centerMarker.on('dragend', function () {
        var ll = A.centerMarker.getLatLng();
        s.lat = Math.round(ll.lat * 1e6) / 1e6; s.lng = Math.round(ll.lng * 1e6) / 1e6;
        A.dirty = true; redrawZones(); renderList();
      });
    }
  }

  function selectZone(id) {
    A.sel = id;
    redrawZones(); renderEditor(); renderList();
    var z = selectedZone();
    if (z && A.map) {
      if (z.type === 'circle') A.map.panTo([z.lat, z.lng]);
      else if (z.points && z.points.length) A.map.fitBounds(L.latLngBounds(z.points), { padding: [40, 40], maxZoom: 17 });
    }
  }

  function renderEditor() {
    var box = document.getElementById('azEdit');
    var z = selectedZone();
    if (!box) return;
    if (!z) { box.innerHTML = ''; return; }
    var isLine = z.type === 'line';
    box.innerHTML =
      '<div class="az-edit">' +
        '<b>' + (isLine ? 'Vùng theo đường' : 'Vùng tròn') + '</b>' +
        '<label>Tên vùng</label><input type="text" id="azName" maxlength="40" value="' + esc(z.name) + '">' +
        '<label>Tiền phụ thu cho chuyến đi/đến vùng này (đ)</label><input type="number" inputmode="numeric" id="azAmount" min="0" step="1000" value="' + esc(z.amount) + '">' +
        (isLine
          ? '<label>Độ rộng quanh đường: <span id="azSizeVal">' + (z.widthM || 60) + '</span> m (mỗi bên)</label><input type="range" id="azSize" min="20" max="300" step="10" value="' + (z.widthM || 60) + '">'
          : '<label>Bán kính: <span id="azSizeVal">' + (z.radiusM || 300) + '</span> m</label><input type="range" id="azSize" min="50" max="3000" step="50" value="' + (z.radiusM || 300) + '">') +
        '<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="azEnabled"' + (z.enabled === false ? '' : ' checked') + '> Đang áp dụng</label>' +
        '<div class="az-bar"><button type="button" id="azDel" style="background:#C62828">Xoá vùng này</button>' +
        '<button type="button" id="azClose" class="secondary-btn">Bỏ chọn</button></div>' +
        (isLine ? '' : '<div class="hint" style="margin:0">Kéo chấm đánh dấu trên bản đồ để dời tâm vùng.</div>') +
      '</div>';
    document.getElementById('azName').oninput = function () { z.name = this.value.slice(0, 40); A.dirty = true; redrawZones(); renderList(); };
    document.getElementById('azAmount').oninput = function () { z.amount = Math.max(0, Math.min(500000, Math.round(Number(this.value) || 0))); A.dirty = true; redrawZones(); renderList(); };
    document.getElementById('azSize').oninput = function () {
      var v = Number(this.value);
      if (isLine) z.widthM = v; else z.radiusM = v;
      document.getElementById('azSizeVal').textContent = v;
      A.dirty = true; redrawZones();
    };
    document.getElementById('azEnabled').onchange = function () { z.enabled = this.checked; A.dirty = true; redrawZones(); renderList(); };
    document.getElementById('azDel').onclick = function () {
      if (!confirm('Xoá vùng "' + (z.name || '') + '"?')) return;
      A.zones = A.zones.filter(function (x) { return x.id !== z.id; });
      A.sel = null; A.dirty = true; redrawZones(); renderEditor(); renderList();
    };
    document.getElementById('azClose').onclick = function () { A.sel = null; redrawZones(); renderEditor(); renderList(); };
  }

  function renderList() {
    var el = document.getElementById('azList');
    if (!el) return;
    if (!A.zones.length) { el.innerHTML = '<div class="hint">Chưa có vùng phụ thu nào.</div>'; return; }
    el.innerHTML = A.zones.map(function (z) {
      return '<div class="az-item' + (z.id === A.sel ? ' sel' : '') + (z.enabled === false ? ' off' : '') + '" data-id="' + esc(z.id) + '">' +
        '<span>' + (z.type === 'line' ? '&#128739; ' : '&#9711; ') + esc(z.name || '(chưa đặt tên)') + '</span><b>+' + money(z.amount) + '</b></div>';
    }).join('');
    Array.prototype.forEach.call(el.querySelectorAll('.az-item'), function (n) {
      n.onclick = function () { selectZone(n.getAttribute('data-id')); };
    });
  }

  function saveAll() {
    if (A.busy) return;
    if (typeof currentUser === 'undefined' || !currentUser) return;
    A.busy = true;
    azStatus('Đang lưu...');
    gs('saveSpecialZones', currentUser.username, A.zones).then(function (res) {
      A.busy = false;
      if (res && res.success) {
        A.zones = res.zones || A.zones; A.dirty = false;
        if (A.sel && !selectedZone()) A.sel = null;
        redrawZones(); renderEditor(); renderList();
        azStatus('Đã lưu ' + A.zones.length + ' vùng. Có hiệu lực ngay cho mọi tài xế.');
        D.data = null; // buộc tài xế tải lại danh sách vùng
      } else {
        azStatus((res && res.message) || 'Không lưu được.', true);
      }
    }, function (e) { A.busy = false; azStatus('Lỗi: ' + (e && e.message ? e.message : e), true); });
  }

  function openAdminZones() {
    injectCss();
    buildAdminUi();
    HDLib.leaflet().then(function () {
      if (!A.inited) {
        A.inited = true;
        A.map = L.map('adminZonesMap').setView([10.7769, 106.7009], 12);
        addBaseTiles_(A.map, 19);
        A.map.on('click', function (e) {
          if (A.mode === 'circle') addCircle(e.latlng);
          else if (A.mode === 'line') addWaypoint(e.latlng);
        });
        A.map.on('zoomend', function () { refreshLineWeights(A.map, A.group); });
        if (navigator.geolocation) {
          navigator.geolocation.getCurrentPosition(function (p) {
            if (!A.zones.length) A.map.setView([p.coords.latitude, p.coords.longitude], 14);
          }, function () {}, { timeout: 8000, maximumAge: 60000 });
        }
        azStatus('Đang tải danh sách vùng...');
        gs('getSpecialZones').then(function (res) {
          A.zones = (res && res.zones) || [];
          azStatus('');
          redrawZones(); renderList();
          var withGeo = A.zones.filter(function (z) { return z.type === 'line' ? z.points && z.points.length : z.lat; })[0];
          if (withGeo) A.map.setView(withGeo.type === 'line' ? withGeo.points[0] : [withGeo.lat, withGeo.lng], 13);
        }, function () { azStatus('Không tải được danh sách vùng.', true); });
        renderList();
      }
      setTimeout(function () { A.map.invalidateSize(); }, 150);
    });
  }

  // ---------------------------------------------------------------- móc vào index.html
  window.HDRadar = {
    onTab: function (tabId) { if (tabId === 'mapTab') startRadar(); else stopRadar(); },
    onAdminTab: function (tabId) { if (tabId === 'adminTabZones') openAdminZones(); }
  };
})();
