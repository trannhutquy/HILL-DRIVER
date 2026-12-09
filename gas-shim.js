/*
 * Lớp chuyển đổi: giả lập google.script.run của Apps Script bằng fetch().
 * Nhờ vậy toàn bộ code giao diện cũ (khoảng 50 chỗ gọi google.script.run...)
 * chạy tiếp mà KHÔNG phải sửa. Mọi lệnh gọi được gửi tới Web App Apps Script
 * dưới dạng POST JSON: { fn: "tenHam", args: [...] }.
 *
 * BẢN TĂNG TỐC:
 *  1) Các lệnh gọi phát ra cùng lúc (vd lúc vào app) được GỘP thành 1 request -> chỉ chờ Apps Script 1 lần.
 *  2) Tìm địa chỉ / gợi ý / định vị ngược / tính đường đi / thời tiết được gọi TRỰC TIẾP từ điện thoại
 *     (Nominatim, OSRM, Open-Meteo), chạy song song, không đi vòng qua Apps Script nữa.
 *     Nếu gọi trực tiếp lỗi (mạng yếu, bị giới hạn...) sẽ tự quay về cách cũ qua Apps Script.
 *  3) Tự "đánh thức" Apps Script khi mở lại app sau một lúc không dùng.
 */
(function () {
  'use strict';
  var CFG = window.HD_CONFIG || {};
  var TIMEOUT_MS = 60000;      // Apps Script đôi khi phản hồi chậm (khởi động lạnh)
  var DIRECT_TIMEOUT_MS = 4500; // giảm từ 9s xuống 4.5s để trên 4G không bị treo chờ lâu

  var NOMINATIM = 'https://nominatim.openstreetmap.org';
  // Dịch vụ dự phòng: Photon (komoot) cũng dùng dữ liệu OpenStreetMap nhưng
  // được thiết kế cho tìm kiếm/gợi ý địa chỉ, có CORS cho trình duyệt và ít bị
  // chặn hơn Nominatim. Dùng khi Nominatim báo bận/chặn (HTTP 403, 429...).
  var PHOTON = 'https://photon.komoot.io';
  var OSRM = 'https://router.project-osrm.org';
  var OSRM_BACKUP = 'https://routing.openstreetmap.de/routed-car';
  var METEO = 'https://api.open-meteo.com/v1/forecast';
  // Bán kính ưu tiên (không phải giới hạn cứng): địa chỉ quanh vị trí hiện tại
  // được xếp hạng trước, nhưng điểm đến ở xa vẫn tìm thấy (trước đây dùng
  // bounded=1 nên địa chỉ ngoài 20km biến mất khỏi danh sách gợi ý).
  var SUGGEST_RADIUS_KM = 20;
  var GEOCODE_BIAS_RADIUS_KM = 50; // ưu tiên nhẹ quanh điểm đi khi tìm toạ độ điểm đến
  var NOMINATIM_BLOCK_MS = 10 * 60 * 1000; // Nominatim lỗi -> tạm dùng Photon 10 phút
  var nominatimBlockedUntil = 0;

  var lastApiAt = Date.now();

  // ------------------------------------------------------------------
  // 1) GỌI APPS SCRIPT (có gộp request)
  // ------------------------------------------------------------------
  function postRaw(payload) {
    var url = CFG.API_URL;
    if (!url || /PASTE_|XXXX/.test(url)) {
      return Promise.reject(new Error('Chưa cấu hình API_URL trong file config.js.'));
    }
    if (navigator.onLine === false) {
      return Promise.reject(new Error('Không có kết nối mạng. Vui lòng kiểm tra Wi-Fi/4G rồi thử lại.'));
    }
    var ctrl = ('AbortController' in window) ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
    var t0 = Date.now();
    var isPingOnly = payload && payload.fn === 'ping' && !payload.batch;
    lastApiAt = t0;

    function reportPost(ok) {
      if (typeof window.__hdReportMetric !== 'function') return;
      var ms = Date.now() - t0;
      window.__hdReportMetric(isPingOnly ? 'net' : 'data', ms, ok);
    }

    // Dùng text/plain để trình duyệt coi là "simple request" -> KHÔNG bị preflight CORS
    // (Apps Script không xử lý được preflight OPTIONS).
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) throw new Error('Máy chủ trả về lỗi HTTP ' + res.status + '.');
      return res.text();
    }).then(function (text) {
      var json;
      try { json = JSON.parse(text); } catch (e) {
        throw new Error('Máy chủ trả dữ liệu không hợp lệ. Hãy kiểm tra Web App đã triển khai với quyền truy cập "Bất kỳ ai" (Anyone).');
      }
      reportPost(true);
      return json;
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      reportPost(false);
      if (err && err.name === 'AbortError') throw new Error('Máy chủ phản hồi quá lâu. Vui lòng thử lại.');
      if (err instanceof TypeError) throw new Error('Không kết nối được máy chủ. Kiểm tra mạng hoặc quyền truy cập của Web App.');
      throw err;
    });
  }

  // Các lệnh gọi trong CÙNG 1 nhịp (vd enterApp gọi 8 hàm liền) được gom thành 1 request.
  var queue = [];
  var flushTimer = null;

  function flush() {
    var items = queue;
    queue = [];
    flushTimer = null;
    if (!items.length) return;

    if (items.length === 1) {
      var one = items[0];
      postRaw({ fn: one.fn, args: one.args }).then(function (json) {
        if (!json || json.ok !== true) throw new Error((json && json.error) || 'Lỗi máy chủ.');
        one.resolve(json.result);
      }).catch(one.reject);
      return;
    }

    postRaw({ batch: items.map(function (it) { return { fn: it.fn, args: it.args }; }) }).then(function (json) {
      if (json && json.ok === true && Array.isArray(json.results)) {
        items.forEach(function (it, i) {
          var r = json.results[i];
          if (r && r.ok === true) it.resolve(r.result);
          else it.reject(new Error((r && r.error) || 'Lỗi máy chủ.'));
        });
        return;
      }
      // Máy chủ chưa cập nhật Code.gs (không hiểu "batch") -> gửi lẻ từng lệnh như cũ
      items.forEach(function (it) {
        postRaw({ fn: it.fn, args: it.args }).then(function (j) {
          if (!j || j.ok !== true) throw new Error((j && j.error) || 'Lỗi máy chủ.');
          it.resolve(j.result);
        }).catch(it.reject);
      });
    }).catch(function (err) {
      items.forEach(function (it) { it.reject(err); });
    });
  }

  function callApi(fn, args) {
    return new Promise(function (resolve, reject) {
      queue.push({ fn: fn, args: args || [], resolve: resolve, reject: reject });
      if (!flushTimer) flushTimer = setTimeout(flush, 0);
    });
  }

  // ------------------------------------------------------------------
  // 2) GỌI TRỰC TIẾP DỊCH VỤ BẢN ĐỒ TỪ TRÌNH DUYỆT
  // ------------------------------------------------------------------
  function fetchJson(url, timeoutMs) {
    var ctrl = ('AbortController' in window) ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || DIRECT_TIMEOUT_MS) : null;
    var t0 = Date.now();
    return fetch(url, { signal: ctrl ? ctrl.signal : undefined, credentials: 'omit' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (j) {
        if (timer) clearTimeout(timer);
        if (typeof window.__hdReportMetric === 'function') window.__hdReportMetric('net', Date.now() - t0, true);
        return j;
      }, function (e) {
        if (timer) clearTimeout(timer);
        if (typeof window.__hdReportMetric === 'function') window.__hdReportMetric('net', Date.now() - t0, false);
        throw e;
      });
  }

  // Cache nhỏ trong bộ nhớ + localStorage (6 giờ) để gõ lại / bấm lại cùng địa chỉ là có ngay
  var MEM = {};
  var LS_PREFIX = 'hdc:';
  var CACHE_TTL = 6 * 3600 * 1000;
  var LS_MAX = 120;
  // Gộp các lệnh ĐANG chạy trùng nhau (vd vừa tải trước vừa bấm tính tiền) -> chỉ 1 request
  var GEO_INFLIGHT = {};
  var ROUTE_INFLIGHT = {};
  function cacheGet(key) {
    var m = MEM[key];
    if (m && Date.now() - m.t < CACHE_TTL) return m.v;
    try {
      var raw = localStorage.getItem(LS_PREFIX + key);
      if (raw) {
        var o = JSON.parse(raw);
        if (o && Date.now() - o.t < CACHE_TTL) { MEM[key] = o; return o.v; }
        localStorage.removeItem(LS_PREFIX + key);
      }
    } catch (e) {}
    return null;
  }
  function cachePut(key, v) {
    var o = { t: Date.now(), v: v };
    MEM[key] = o;
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(LS_PREFIX) === 0) keys.push(k);
      }
      if (keys.length >= LS_MAX) {
        keys.sort(function (a, b) {
          var ta = 0, tb = 0;
          try { ta = JSON.parse(localStorage.getItem(a)).t; } catch (e) {}
          try { tb = JSON.parse(localStorage.getItem(b)).t; } catch (e) {}
          return ta - tb;
        });
        for (var j = 0; j < 30 && j < keys.length; j++) localStorage.removeItem(keys[j]);
      }
      localStorage.setItem(LS_PREFIX + key, JSON.stringify(o));
    } catch (e) {}
  }
  function normText(t) { return String(t || '').trim().toLowerCase().replace(/\s+/g, ' '); }

  function viewbox(lat, lng, radiusKm) {
    var latDelta = radiusKm / 111;
    var cosLat = Math.cos(lat * Math.PI / 180);
    var lngDelta = radiusKm / (111 * (Math.abs(cosLat) > 0.01 ? Math.abs(cosLat) : 0.01));
    return (lng - lngDelta) + ',' + (lat + latDelta) + ',' + (lng + lngDelta) + ',' + (lat - latDelta);
  }

  // ------------------------------------------------------------------
  // DỰ PHÒNG PHOTON: cùng dữ liệu OpenStreetMap, trả kết quả đúng dạng
  // { lat, lng, displayName } như Nominatim để phần còn lại không phải sửa.
  // ------------------------------------------------------------------
  function nominatimBlocked() { return Date.now() < nominatimBlockedUntil; }
  function markNominatimBlocked() { nominatimBlockedUntil = Date.now() + NOMINATIM_BLOCK_MS; }

  // Photon đôi khi trả 503/429 khi có nhiều yêu cầu dồn dập -> thử lại tối đa
  // 3 lần (chờ 0,8s rồi 1,8s) thay vì báo lỗi ngay.
  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }
  function photonFetch(url) {
    var attemptNo = 0;
    function attempt() {
      attemptNo++;
      return fetchJson(url).catch(function (err) {
        if (attemptNo >= 2) throw err;
        return delay(500).then(attempt);
      });
    }
    return attempt();
  }

  function photonDisplayName(p) {
    p = p || {};
    var parts = [];
    function add(v) {
      v = String(v || '').trim();
      if (v && parts.indexOf(v) === -1) parts.push(v);
    }
    var street = String(p.street || '').trim();
    var house = String(p.housenumber || '').trim();
    if (house && street && street.indexOf(house) === -1) street = house + ' ' + street;
    else if (house && !street) street = house;
    if (!street) street = String(p.name || '').trim();
    // Địa điểm có tên riêng (quán, bệnh viện, toà nhà...) -> hiện tên trước địa chỉ
    var poiName = String(p.name || '').trim();
    if (poiName && poiName !== String(p.street || '').trim() && poiName !== street) add(poiName);
    add(street);
    add(p.locality);
    add(p.district);
    add(p.city);
    add(p.state);
    add(p.country);
    return parts.join(', ');
  }

  function photonSearch(query, nearLat, nearLng, limit) {
    var url = PHOTON + '/api/?q=' + encodeURIComponent(query) + '&limit=' + (limit || 6) +
              '&bbox=' + VN_BBOX + '&location_bias_scale=0.4';
    var lat = Number(nearLat), lng = Number(nearLng);
    if (!isNaN(lat) && !isNaN(lng) && Math.abs(lat) > 0.0001 && Math.abs(lng) > 0.0001) {
      url += '&lat=' + lat + '&lon=' + lng;
    }
    return photonFetch(url).then(function(j) {
      var feats = (j && j.features) || [];
      return feats.filter(function(f) {
        var cc = f.properties && f.properties.countrycode;
        return !cc || String(cc).toUpperCase() === 'VN';
      }).map(function(f) {
        var c = (f.geometry && f.geometry.coordinates) || [];
        return { lat: Number(c[1]), lng: Number(c[0]), displayName: photonDisplayName(f.properties) };
      }).filter(function(it) { return !isNaN(it.lat) && !isNaN(it.lng) && it.displayName; });
    });
  }

  function photonReverse(lat, lng) {
    var url = PHOTON + '/reverse?lon=' + lng + '&lat=' + lat + '&limit=1';
    return photonFetch(url).then(function(j) {
      var feats = (j && j.features) || [];
      if (!feats.length) return '';
      return photonDisplayName(feats[0].properties);
    });
  }

  // Giải mã polyline (độ chính xác 5 chữ số) của OSRM -> [[lat,lng], ...]
  function decodePolyline(str) {
    var index = 0, lat = 0, lng = 0, out = [];
    while (index < str.length) {
      var b, shift = 0, result = 0;
      do { b = str.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lat += (result & 1) ? ~(result >> 1) : (result >> 1);
      shift = 0; result = 0;
      do { b = str.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lng += (result & 1) ? ~(result >> 1) : (result >> 1);
      out.push([lat / 1e5, lng / 1e5]);
    }
    return out;
  }

  var DIRECT = {};

  // ------------------------------------------------------------------
  // TÌM ĐỊA CHỈ (v2): chạy SONG SONG Photon (nhanh, hợp gõ dở) + Nominatim
  // (chính xác số nhà), gộp - khử trùng - rút gọn tên. Kết quả đầu tiên có dữ
  // liệu chỉ chờ thêm tối đa SUGGEST_GRACE_MS cho dịch vụ còn lại.
  // ------------------------------------------------------------------
  var VN_BBOX = '102.1,8.3,109.6,23.5';   // khung toạ độ Việt Nam (Photon)
  var SUGGEST_GRACE_MS = 700;
  var NOMINATIM_MIN_GAP_MS = 1000;        // chính sách Nominatim: tối đa 1 yêu cầu/giây
  var nominatimNextAt = 0;

  function hasPt(lat, lng) {
    return !isNaN(lat) && !isNaN(lng) && Math.abs(lat) > 0.0001 && Math.abs(lng) > 0.0001;
  }
  function haversineKm(lat1, lng1, lat2, lng2) {
    var R = 6371, rad = Math.PI / 180;
    var dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  // Bỏ dấu tiếng Việt để so sánh trùng tên
  function stripVi(s) {
    s = String(s || '').toLowerCase();
    try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {}
    return s.replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, ' ').trim();
  }
  // "Số 12/3/4 Nguyễn Huệ" -> "12 Nguyễn Huệ": biến thể dự phòng khi địa chỉ có hẻm/ngõ
  // mà OpenStreetMap chưa có số nhà chi tiết đó.
  function simplifyQuery(q) {
    var s = String(q || '').trim().replace(/\s+/g, ' ');
    s = s.replace(/^(số nhà|số|so)\s+/i, '');
    s = s.replace(/\b(\d+[a-zA-Z]?)(?:[\/\-]\d+[a-zA-Z]?)+/, '$1');
    return s;
  }

  // Tên ngắn gọn từ dữ liệu Nominatim: [tên địa điểm], số nhà + đường, phường, quận, tỉnh
  function nominatimName(it) {
    var a = (it && it.address) || {};
    var parts = [];
    function add(v) {
      v = String(v || '').trim();
      if (v && parts.indexOf(v) === -1) parts.push(v);
    }
    var road = a.road || a.pedestrian || a.footway || a.path || '';
    var line = (a.house_number && road) ? (a.house_number + ' ' + road) : (road || a.house_number || '');
    var poi = (it && it.name && it.name !== road && it.name !== a.house_number) ? it.name : '';
    add(poi);
    add(line);
    if (parts.length) {
      add(a.quarter || a.neighbourhood);
      add(a.suburb);
      add(a.city_district || a.county);
      add(a.city || a.town || a.village || a.municipality);
      add(a.state);
      return parts.join(', ');
    }
    // Kết quả là khu vực hành chính: dùng display_name nhưng bỏ mã bưu chính và "Việt Nam"
    return String((it && it.display_name) || '')
      .replace(/,\s*\d{5,6}\s*(?=,|$)/g, '')
      .replace(/,\s*Việt Nam\s*$/i, '');
  }

  function nominatimThrottle(suggest) {
    var now = Date.now();
    var wait = Math.max(0, nominatimNextAt - now);
    if (suggest && wait > NOMINATIM_MIN_GAP_MS * 0.6) return null; // hàng đợi đã dài: bỏ qua cho nhanh
    nominatimNextAt = now + wait + NOMINATIM_MIN_GAP_MS;
    return wait ? delay(wait) : Promise.resolve();
  }

  function nominatimSearch(query, lat, lng, limit, radiusKm, suggest) {
    var url = NOMINATIM + '/search?format=json&addressdetails=1&accept-language=vi&dedupe=1&countrycodes=vn' +
              '&limit=' + (limit || 6) + '&q=' + encodeURIComponent(query);
    // viewbox KHÔNG kèm bounded=1: chỉ ưu tiên khu vực đang đứng, không loại địa chỉ ở nơi khác.
    if (hasPt(lat, lng)) url += '&viewbox=' + viewbox(lat, lng, radiusKm);
    var gate = nominatimThrottle(suggest);
    if (!gate) return Promise.resolve([]);
    return gate.then(function () {
      return fetchJson(url);
    }).then(function (arr) {
      if (!Array.isArray(arr)) throw new Error('bad');
      return arr.map(function (it) {
        return { lat: parseFloat(it.lat), lng: parseFloat(it.lon), displayName: nominatimName(it), exact: !!(it.address && it.address.house_number) };
      }).filter(function (it) { return !isNaN(it.lat) && !isNaN(it.lng) && it.displayName; });
    });
  }

  // Gộp nhiều danh sách (xen kẽ để giữ độ liên quan), khử trùng theo toạ độ gần nhau / tên giống nhau
  function mergeResults(lists, limit) {
    var out = [];
    function isDup(it) {
      var n = stripVi(it.displayName);
      for (var i = 0; i < out.length; i++) {
        var d = haversineKm(it.lat, it.lng, out[i].lat, out[i].lng);
        if (d < 0.03) return true;
        if (d < 0.5 && stripVi(out[i].displayName) === n) return true;
      }
      return false;
    }
    var maxLen = 0, i, j;
    for (i = 0; i < lists.length; i++) maxLen = Math.max(maxLen, lists[i].length);
    for (j = 0; j < maxLen && out.length < limit; j++) {
      for (i = 0; i < lists.length && out.length < limit; i++) {
        var it = lists[i][j];
        if (it && !isDup(it)) out.push({ lat: it.lat, lng: it.lng, displayName: it.displayName });
      }
    }
    return out;
  }

  // Chạy Nominatim + Photon song song.
  // waitAll=false (gợi ý khi gõ): có kết quả đầu tiên là chỉ chờ thêm SUGGEST_GRACE_MS.
  // waitAll=true (tìm toạ độ chính thức): chờ cả hai để chọn kết quả tốt nhất.
  function searchBoth(query, lat, lng, limit, radiusKm, waitAll) {
    var nomP = nominatimBlocked() ? Promise.resolve([]) :
      nominatimSearch(query, lat, lng, limit, radiusKm, !waitAll).catch(function () { markNominatimBlocked(); return []; });
    var phoP = photonSearch(query, lat, lng, limit).catch(function () { return []; });
    return new Promise(function (resolve) {
      var res = [null, null], got = 0, finished = false, timer = null;
      function finish() {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve(mergeResults([res[0] || [], res[1] || []], limit));
      }
      [nomP, phoP].forEach(function (p, idx) {
        p.then(function (items) {
          res[idx] = items || [];
          got++;
          if (got === 2) return finish();
          if (res[idx].length && !timer) {
            // Trên 4G (IP chung CGNAT), Nominatim rất dễ bị nghẽn nhiều giây:
            // nếu 1 bên đã có kết quả, chỉ chờ bên kia tối đa 750ms (geocode) hoặc SUGGEST_GRACE_MS (gợi ý).
            var grace = waitAll ? (idx === 0 ? 180 : 750) : SUGGEST_GRACE_MS;
            timer = setTimeout(finish, grace);
          }
        });
      });
    });
  }

  // Thử câu gốc; nếu không ra gì thì thử biến thể rút gọn (bỏ "số", bỏ phần hẻm/ngõ sau dấu /)
  function smartSearch(query, lat, lng, limit, radiusKm, waitAll) {
    return searchBoth(query, lat, lng, limit, radiusKm, waitAll).then(function (items) {
      if (items.length) return items;
      var simp = simplifyQuery(query);
      if (!simp || simp === query) return items;
      return searchBoth(simp, lat, lng, limit, radiusKm, waitAll);
    });
  }

  var DIRECT = {};

  // Gợi ý địa chỉ khi gõ
  DIRECT.searchAddressSuggestions = function (query, nearLat, nearLng) {
    query = String(query || '').trim();
    if (!query || query.length < 3) return Promise.resolve({ success: true, items: [] });
    var lat = Number(nearLat), lng = Number(nearLng);
    var keyRaw = normText(query);
    if (hasPt(lat, lng)) keyRaw += '|' + lat.toFixed(2) + ',' + lng.toFixed(2);
    var key = 'sg2:' + keyRaw;
    var hit = cacheGet(key);
    if (hit) return Promise.resolve({ success: true, items: hit });
    return smartSearch(query, lat, lng, 7, SUGGEST_RADIUS_KM, false).then(function (items) {
      if (items.length) cachePut(key, items);
      return { success: true, items: items };
    });
  };

  // Địa chỉ chữ -> toạ độ
  // nearLat/nearLng (không bắt buộc): vị trí để ưu tiên khi tên đường/địa chỉ
  // trùng ở nhiều tỉnh/thành. Chỉ là ưu tiên nhẹ (không giới hạn cứng).
  DIRECT.geocodeAddress = function (address, nearLat, nearLng) {
    if (!address) return Promise.resolve({ success: false, message: 'Địa chỉ trống.' });
    var lat = Number(nearLat), lng = Number(nearLng);
    var key = 'geo2:' + normText(address) + (hasPt(lat, lng) ? '|' + lat.toFixed(2) + ',' + lng.toFixed(2) : '');
    var hit = cacheGet(key);
    if (hit) return Promise.resolve(hit);
    if (GEO_INFLIGHT[key]) return GEO_INFLIGHT[key];

    var out = smartSearch(address, lat, lng, 5, GEOCODE_BIAS_RADIUS_KM, true).then(function (items) {
      var first = items[0];
      if (!first) {
        return { success: false, message: 'Không tìm thấy địa chỉ "' + address + '". Hãy nhập rõ hơn (số nhà, đường, phường/xã, quận/huyện, tỉnh/thành) hoặc dùng nút "Lấy vị trí hiện tại".' };
      }
      var res = { success: true, lat: first.lat, lng: first.lng, displayName: first.displayName };
      cachePut(key, res);
      return res;
    });
    GEO_INFLIGHT[key] = out;
    function clearInflight() { delete GEO_INFLIGHT[key]; }
    out.then(clearInflight, clearInflight);
    return out;
  };

  // Toạ độ -> địa chỉ chữ
  DIRECT.reverseGeocode = function (lat, lng) {
    lat = Number(lat); lng = Number(lng);
    var key = 'rev2:' + lat.toFixed(4) + ',' + lng.toFixed(4);
    var hit = cacheGet(key);
    if (hit) return Promise.resolve(hit);
    // accept-language=vi + zoom=18: lấy địa chỉ chi tiết nhất (tới đường/số nhà
    // nếu OpenStreetMap có dữ liệu) và hiển thị bằng tiếng Việt.
    var url = NOMINATIM + '/reverse?format=json&addressdetails=1&accept-language=vi&zoom=18&lat=' + lat + '&lon=' + lng;

    function viaNominatim() {
      var gate = nominatimThrottle(true);
      if (!gate) return Promise.resolve(''); // đang quá tải theo giới hạn 1 yêu cầu/giây -> dùng Photon
      return gate.then(function () { return fetchJson(url, 4500); }).then(function (json) {
        if (!json || json.error) throw new Error('bad');
        return nominatimName(json);
      });
    }
    function viaPhoton() { return photonReverse(lat, lng); }

    var p;
    if (nominatimBlocked()) {
      p = viaPhoton();
    } else {
      // Chạy song song Nominatim + Photon:
      // - Nominatim trả lời trước -> dùng luôn (chi tiết địa chỉ VN tốt hơn).
      // - Photon trả lời trước -> chỉ chờ thêm tối đa 900ms cho Nominatim; quá giờ thì trả ngay
      //   kết quả Photon (không bắt tài xế chờ 5-9s khi Nominatim chậm).
      var nomP = viaNominatim().catch(function () { markNominatimBlocked(); return ''; });
      var phoP = viaPhoton().catch(function () { return ''; });
      p = new Promise(function (resolve) {
        var settled = false;
        var nomDone = false, phoDone = false;
        var phoName = '';
        var graceTimer = null;
        function finish(val) {
          if (settled) return;
          settled = true;
          if (graceTimer) clearTimeout(graceTimer);
          resolve(val || '');
        }
        nomP.then(function (name) {
          nomDone = true;
          if (name) {
            if (settled) cachePut(key, { success: true, displayName: name });
            else finish(name);
          } else if (phoDone) {
            finish(phoName);
          }
        });
        phoP.then(function (name) {
          phoDone = true;
          phoName = name || '';
          if (settled) return;
          if (nomDone) {
            finish(phoName);
          } else if (phoName) {
            graceTimer = setTimeout(function () { finish(phoName); }, 900);
          }
        });
      });
    }
    return p.then(function (name) {
      var res = { success: true, displayName: name || (lat.toFixed(6) + ', ' + lng.toFixed(6)) };
      if (name) cachePut(key, res);
      return res;
    });
  };

  // Cache tuyến đường ngắn hạn: cùng 1 chuyến bấm lại / sửa đồ ăn / đổi phụ thu
  // sẽ không phải gọi OSRM lại -> kết quả hiện ra gần như tức thì.
  var ROUTE_TTL = 5 * 60 * 1000; // 5 phút
  var ROUTE_MEM = {};

  function fetchOneOsrm_(baseUrl, coordsPath, timeoutMs) {
    var url = baseUrl + '/route/v1/driving/' + coordsPath + '?overview=simplified&geometries=polyline';
    return fetchJson(url, timeoutMs).then(function (json) {
      if (!json || json.code !== 'Ok' || !json.routes || !json.routes.length) throw new Error('no route');
      var r = json.routes[0];
      return { distanceKm: r.distance / 1000, durationMin: r.duration / 60, path: decodePolyline(r.geometry) };
    });
  }

  // Đua song song có trễ (hedged request) cho 4G:
  // - Gọi máy chủ OSRM chính trước (payload nhẹ overview=simplified, giữ nguyên 100% quãng đường).
  // - Nếu quá 1.8s trên 4G chưa trả lời (hoặc lỗi sớm) -> gọi thêm máy chủ dự phòng OSM.de, bên nào về trước lấy luôn!
  function osrmRoute(oLat, oLng, dLat, dLng) {
    var key = Number(oLat).toFixed(5) + ',' + Number(oLng).toFixed(5) + ';' +
              Number(dLat).toFixed(5) + ',' + Number(dLng).toFixed(5);
    var hit = ROUTE_MEM[key];
    if (hit && Date.now() - hit.t < ROUTE_TTL) return Promise.resolve(hit.v);
    if (ROUTE_INFLIGHT[key]) return ROUTE_INFLIGHT[key];
    var coordsPath = oLng + ',' + oLat + ';' + dLng + ',' + dLat;

    var out = new Promise(function (resolve, reject) {
      var settled = false;
      var failures = 0;
      var backupStarted = false;
      var hedgeTimer = null;

      function win(v) {
        if (settled) return;
        settled = true;
        if (hedgeTimer) clearTimeout(hedgeTimer);
        ROUTE_MEM[key] = { t: Date.now(), v: v };
        resolve(v);
      }
      function lose(err) {
        failures++;
        if (!backupStarted) {
          startBackup();
          return;
        }
        if (!settled && failures >= 2) {
          settled = true;
          if (hedgeTimer) clearTimeout(hedgeTimer);
          reject(err || new Error('no route'));
        }
      }
      function startBackup() {
        if (backupStarted || settled) return;
        backupStarted = true;
        if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
        fetchOneOsrm_(OSRM_BACKUP, coordsPath, 5500).then(win, lose);
      }

      hedgeTimer = setTimeout(startBackup, 1800);
      fetchOneOsrm_(OSRM, coordsPath, 5500).then(win, lose);
    });

    ROUTE_INFLIGHT[key] = out;
    function clearRouteInflight() { delete ROUTE_INFLIGHT[key]; }
    out.then(clearRouteInflight, clearRouteInflight);
    return out;
  }

  // ------------------------------------------------------------------
  // THỜI TIẾT CHÍNH XÁC HƠN
  // - Lấy 1 lần: hiện tại + nowcast 15 phút (90 phút tới) + dự báo theo giờ.
  // - "Đang mưa" = mã WMO báo mưa/dông, hoặc lượng mưa hiện tại, hoặc nowcast
  //   của chính khung 15 phút đang diễn ra (bắt được lúc mưa vừa bắt đầu mà
  //   trường "current" của Open-Meteo chưa kịp cập nhật).
  // - "Sắp mưa" = trong 90 phút tới có khung 15 phút báo mưa với xác suất đủ cao.
  // - Kèm cảm giác như/độ ẩm/gió/mây để hiển thị chi tiết, đúng hơn.
  // - Cache 5 phút theo ô ~1km: bấm lại hoặc vừa tính tiền xong không gọi API liên tục.
  // ------------------------------------------------------------------
  var WX_TTL = 10 * 60 * 1000; // 10 phút theo ô ~2km (tận dụng tối đa dữ liệu badge thời tiết đã tải lúc mở app)
  var WX_MEM = {};
  var WX_INFLIGHT = {};
  var WX_RAIN_CODES = [51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99];
  var WX_STORM_CODES = [95, 96, 99];
  var WX_CLOUD_CODES = [2, 3, 45, 48];
  var WX_FIELDS = 'current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,rain,showers,weather_code,cloud_cover,wind_speed_10m,wind_gusts_10m' +
    '&minutely_15=precipitation,precipitation_probability,weather_code' +
    '&hourly=precipitation,precipitation_probability,weather_code' +
    '&forecast_minutely_15=8&forecast_hours=6&timezone=auto';

  function wxNum(v, d) { var n = Number(v); return isNaN(n) ? (d === undefined ? 0 : d) : n; }
  function wxIsRainCode(code) { return WX_RAIN_CODES.indexOf(Number(code)) !== -1; }
  function wxIsStormCode(code) { return WX_STORM_CODES.indexOf(Number(code)) !== -1; }

  // Nhãn tiếng Việt theo mã WMO (để title/badge dễ hiểu thay vì chỉ "nắng/mây/mưa")
  function wxCodeLabel(code, isDay) {
    switch (Number(code)) {
      case 0: return isDay ? 'Trời quang' : 'Trời quang (ban đêm)';
      case 1: return 'Ít mây';
      case 2: return 'Có mây';
      case 3: return 'Nhiều mây';
      case 45: case 48: return 'Sương mù';
      case 51: return 'Mưa phùn nhẹ';
      case 53: return 'Mưa phùn';
      case 55: return 'Mưa phùn dày';
      case 56: case 57: return 'Mưa phùn đóng băng';
      case 61: return 'Mưa nhỏ';
      case 63: return 'Mưa vừa';
      case 65: return 'Mưa to';
      case 66: case 67: return 'Mưa đóng băng';
      case 71: case 73: case 75: return 'Tuyết rơi';
      case 77: return 'Mưa tuyết';
      case 80: return 'Mưa rào nhỏ';
      case 81: return 'Mưa rào vừa';
      case 82: return 'Mưa rào rất to';
      case 85: case 86: return 'Mưa tuyết rào';
      case 95: return 'Dông';
      case 96: case 99: return 'Dông kèm mưa đá';
      default: return 'Không rõ';
    }
  }

  // Chuẩn hoá phản hồi Open-Meteo -> object dùng chung cho badge + tính tiền.
  function wxNormalize(json) {
    json = json || {};
    var c = json.current || {};
    var m = json.minutely_15 || {};
    var times = m.time || [];
    var precs = m.precipitation || [];
    var probs = m.precipitation_probability || [];
    var codes = m.weather_code || [];

    var code = wxNum(c.weather_code, NaN);
    var curPrecip = wxNum(c.precipitation, 0);
    var slot0Precip = precs.length ? wxNum(precs[0], 0) : 0;
    var slot0Prob = probs.length ? wxNum(probs[0], 0) : 0;
    var slot0Code = codes.length ? wxNum(codes[0], NaN) : NaN;
    if (isNaN(code) && !isNaN(slot0Code)) code = slot0Code;

    // Đang mưa: mã WMO là tín hiệu mạnh nhất; nếu chỉ có lượng mưa thì
    // cần thêm xác suất để tránh nhiễu của mô hình.
    var amount = Math.max(curPrecip, slot0Precip);
    var rainByCode = wxIsRainCode(code) || wxIsRainCode(slot0Code);
    var rainByAmount = amount >= 0.2;
    var rainByLight = amount >= 0.1 && slot0Prob >= 50;
    var isRaining = rainByCode || rainByAmount || rainByLight;

    // Xác suất mưa cao nhất trong 60 phút tới
    var probNextHour = 0;
    for (var i = 0; i < Math.min(4, probs.length); i++) probNextHour = Math.max(probNextHour, wxNum(probs[i], 0));
    if (!probs.length) {
      var hp = (json.hourly || {}).precipitation_probability || [];
      if (hp.length) probNextHour = wxNum(hp[0], 0);
    }

    // Sắp mưa: quét các khung 15 phút từ 15 đến 90 phút tới
    var rainSoonMin = null;
    for (var j = 1; j < Math.min(6, times.length); j++) {
      var p = wxNum(precs[j], 0);
      var pr = wxNum(probs[j], 0);
      var cd = wxNum(codes[j], NaN);
      var hit = (wxIsRainCode(cd) && pr >= 40) || (p >= 0.2 && pr >= 50) || (p >= 0.1 && pr >= 70);
      if (hit) { rainSoonMin = j * 15; break; }
    }
    if (rainSoonMin === null && !times.length) {
      var hh = json.hourly || {};
      var hp2 = hh.precipitation_probability || [];
      var hprec = hh.precipitation || [];
      if (hp2.length > 1 && wxNum(hp2[1], 0) >= 60 && wxNum(hprec[1], 0) >= 0.1) rainSoonMin = 60;
    }

    var temp = wxNum(c.temperature_2m, NaN);
    var feels = wxNum(c.apparent_temperature, NaN);
    var isDay = (c.is_day === undefined || c.is_day === null) ? 1 : wxNum(c.is_day, 1);

    var category;
    if (isRaining || wxIsStormCode(code)) category = 'rain';
    else if (WX_CLOUD_CODES.indexOf(Number(code)) !== -1 || wxNum(c.cloud_cover, 0) >= 60) category = 'cloud';
    else category = 'sun';

    return {
      success: true,
      code: isNaN(code) ? null : code,
      codeLabel: wxCodeLabel(code, isDay),
      category: category,
      isDay: isDay,
      isRaining: !!isRaining,
      isStorm: wxIsStormCode(code),
      rainSoonMin: rainSoonMin,
      rainProbabilityNextHour: probNextHour,
      tempC: isNaN(temp) ? null : Math.round(temp),
      apparentTempC: isNaN(feels) ? null : Math.round(feels),
      humidity: (c.relative_humidity_2m === undefined || c.relative_humidity_2m === null) ? null : Math.round(wxNum(c.relative_humidity_2m, 0)),
      windKmh: (c.wind_speed_10m === undefined || c.wind_speed_10m === null) ? null : Math.round(wxNum(c.wind_speed_10m, 0)),
      gustKmh: (c.wind_gusts_10m === undefined || c.wind_gusts_10m === null) ? null : Math.round(wxNum(c.wind_gusts_10m, 0)),
      cloudCover: (c.cloud_cover === undefined || c.cloud_cover === null) ? null : Math.round(wxNum(c.cloud_cover, 0)),
      precipitation: amount,
      updatedAt: Date.now()
    };
  }

  function weatherFetch(lat, lng, timeoutMs) {
    lat = Number(lat); lng = Number(lng);
    if (isNaN(lat) || isNaN(lng)) return Promise.reject(new Error('toạ độ lỗi'));
    var key = (Math.round(lat * 50) / 50) + ',' + (Math.round(lng * 50) / 50);
    var hit = WX_MEM[key];
    if (hit && Date.now() - hit.t < WX_TTL) return Promise.resolve(hit.v);
    if (WX_INFLIGHT[key]) return WX_INFLIGHT[key];
    var url = METEO + '?latitude=' + lat + '&longitude=' + lng + '&' + WX_FIELDS;
    var p = fetchJson(url, timeoutMs || 4500).then(function (j) {
      var w = wxNormalize(j);
      WX_MEM[key] = { t: Date.now(), v: w };
      return w;
    });
    WX_INFLIGHT[key] = p;
    function clearWx() { delete WX_INFLIGHT[key]; }
    p.then(clearWx, clearWx);
    return p;
  }

  // Dùng cho tính tiền: giữ đúng dạng {code, precipitation} mà server đang đọc,
  // nhưng đã gộp nowcast 15 phút -> bắt được lúc mưa vừa bắt đầu.
  function weatherAt(lat, lng) {
    return weatherFetch(lat, lng, 4000).then(function (w) {
      return {
        code: w.code,
        precipitation: w.precipitation,
        isRaining: w.isRaining,
        rainSoonMin: w.rainSoonMin,
        probability: w.rainProbabilityNextHour
      };
    }).catch(function () { return null; });
  }

  function withWaitCap_(promise, maxMs, fallbackVal) {
    return new Promise(function (resolve) {
      var done = false;
      var t = setTimeout(function () {
        if (!done) { done = true; resolve(fallbackVal); }
      }, maxMs);
      promise.then(function (v) {
        if (!done) { done = true; clearTimeout(t); resolve(v); }
      }, function () {
        if (!done) { done = true; clearTimeout(t); resolve(fallbackVal); }
      });
    });
  }

  // Badge thời tiết: gọi trực tiếp từ điện thoại (nhanh, không qua Apps Script).
  // Lỗi mạng -> run() tự quay về Apps Script như cũ.
  DIRECT.getWeatherIcon = function (lat, lng) {
    return weatherFetch(lat, lng, 5000);
  };

  // Tính tiền tối ưu cho 4G:
  // - Đường đi OSRM và thời tiết chạy song song; nếu 2 điểm gần nhau (<3.5km) dùng chung 1 lần hỏi thời tiết.
  // - Ngay khi OSRM có quãng đường, chỉ chờ thời tiết thêm tối đa 650ms (tránh Open-Meteo chậm trên 4G giữ chân cả chuyến).
  DIRECT.calculateFare = function (oLat, oLng, oLabel, dLat, dLng, dLabel, username) {
    oLat = Number(oLat); oLng = Number(oLng); dLat = Number(dLat); dLng = Number(dLng);
    if (isNaN(oLat) || isNaN(oLng) || isNaN(dLat) || isNaN(dLng)) return Promise.reject(new Error('toạ độ lỗi'));
    var sameArea = haversineKm(oLat, oLng, dLat, dLng) < 3.5;
    var wxOriginP = weatherAt(oLat, oLng);
    var wxDestP = sameArea ? wxOriginP : weatherAt(dLat, dLng);

    return osrmRoute(oLat, oLng, dLat, dLng).then(function (route) {
      return Promise.all([
        withWaitCap_(wxOriginP, 650, null),
        withWaitCap_(wxDestP, 650, null)
      ]).then(function (wx) {
        var hint = { origin: wx[0], dest: wx[1] };
        return callApi('calculateFareFast', [oLat, oLng, oLabel, dLat, dLng, dLabel, username, route.distanceKm, route.durationMin, hint])
          .then(function (res) {
            if (res && res.success) { res.path = route.path; return res; }
            if (res && res.code === 'BAD_DISTANCE') throw new Error('bad distance'); // -> server tự tính như cũ
            return res; // lỗi nghiệp vụ khác: trả nguyên cho giao diện hiển thị
          });
      });
    });
  };

  // Tải trước tuyến đường + thời tiết khi đã có đủ 2 toạ độ (người dùng vừa chọn
  // điểm đi/đến hoặc lấy GPS). Nhờ vậy lúc bấm "Tính tiền" chỉ còn chờ đúng 1
  // lệnh máy chủ để áp bảng giá/phụ thu.
  window.__hdPrefetchTrip = function (oLat, oLng, dLat, dLng) {
    oLat = Number(oLat); oLng = Number(oLng); dLat = Number(dLat); dLng = Number(dLng);
    if (isNaN(oLat) || isNaN(oLng) || isNaN(dLat) || isNaN(dLng)) return Promise.resolve();
    return Promise.all([osrmRoute(oLat, oLng, dLat, dLng), weatherAt(oLat, oLng), weatherAt(dLat, dLng)])
      .then(function () {}, function () {});
  };

  // Dùng cho chế độ "Chuyến đi trực tiếp": bù quãng đường theo đường thật nếu GPS bị gián đoạn
  window.__hdOsrmGap = function (lat1, lng1, lat2, lng2) {
    return osrmRoute(lat1, lng1, lat2, lng2);
  };

  // Dùng cho chế độ "Chuyến đi trực tiếp": lấy thời tiết 2 đầu để áp phụ thu mưa & cảnh báo
  window.__hdWeatherPair = function (oLat, oLng, dLat, dLng) {
    return Promise.all([weatherAt(oLat, oLng), weatherAt(dLat, dLng)]).then(function (r) {
      return { origin: r[0], dest: r[1] };
    });
  };

  // Đánh thức Apps Script sớm (ngay khi người dùng chạm ô địa chỉ / bật màn hình) để tránh
  // bị "khởi động lạnh" + mở sẵn kết nối TLS trên 4G trước lúc bấm "Tính tiền".
  window.__hdPrewarm = function () {
    if (Date.now() - lastApiAt < 45 * 1000) return Promise.resolve();
    return callApi('ping', []).then(function () {}, function () {});
  };

  function run(prop, args) {
    var d = DIRECT[prop];
    if (!d) return callApi(prop, args);
    var p;
    try { p = d.apply(null, args); } catch (e) { p = Promise.reject(e); }
    return p.catch(function (err) {
      // Gọi trực tiếp lỗi (mạng yếu, bị giới hạn, server cũ chưa có calculateFareFast...) -> quay về cách cũ
      if (window.console) console.warn('[direct→server]', prop, err && err.message);
      return callApi(prop, args);
    });
  }

  function makeRunner(onOk, onFail) {
    return new Proxy({}, {
      get: function (_, prop) {
        if (prop === 'withSuccessHandler') return function (fn) { return makeRunner(fn, onFail); };
        if (prop === 'withFailureHandler') return function (fn) { return makeRunner(onOk, fn); };
        if (prop === 'withUserObject') return function () { return makeRunner(onOk, onFail); };
        if (typeof prop !== 'string') return undefined;
        return function () {
          var args = Array.prototype.slice.call(arguments);
          run(prop, args).then(
            function (result) { if (onOk) onOk(result); },
            function (err) { if (onFail) onFail(err); else console.error('[API]', prop, err); }
          );
        };
      }
    });
  }

  // ------------------------------------------------------------------
  // 3) ĐÁNH THỨC APPS SCRIPT sớm ngay khi bật lại màn hình điện thoại (>75 giây nghỉ)
  // ------------------------------------------------------------------
  function prewarmOnResume_() {
    if (document.visibilityState === 'visible' && Date.now() - lastApiAt > 75 * 1000) {
      callApi('ping', []).catch(function () {});
    }
  }
  document.addEventListener('visibilitychange', prewarmOnResume_);
  window.addEventListener('focus', prewarmOnResume_);

  window.google = window.google || {};
  window.google.script = window.google.script || {};
  window.google.script.run = makeRunner(null, null);
  window.__hdCallApi = function (fn, args) { return run(fn, args || []); }; // thử trong Console: __hdCallApi('getRainManualOverride', [])
  window.__hdCallServer = callApi; // ép đi qua Apps Script để so sánh tốc độ
})();
