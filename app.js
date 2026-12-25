/**
 * 車庫管家 PWA — 前端主程式 (純 Vanilla JS + Chart.js CDN)
 *
 * 規範重點：
 * 1. 嚴禁寫死任何個人 GAS Web App URL；僅由 localStorage 或網址 ?gas= 綁定。
 * 2. 所有 GAS doPost 一律使用 Content-Type: text/plain;charset=utf-8 以避開 CORS OPTIONS 預檢。
 * 3. Stale-While-Revalidate：啟動時先從 localStorage 秒開渲染，背景同步最新資料。
 * 4. 支援「展示假資料體驗模式」，並於本地執行與後端完全一致的油耗與提醒演算法。
 */
(function () {
  'use strict';

  // ==================== 常數與儲存鍵 ====================
  var STORAGE_KEYS = {
    GAS_URL: 'garage_pwa_gas_url',
    CACHE: 'garage_pwa_cache_v1',
    NICKNAME: 'garage_pwa_nickname',
    THEME: 'garage_pwa_theme',
    SELECTED_VEHICLE: 'garage_pwa_selected_vehicle',
    DEMO_DATA: 'garage_pwa_demo_data_v1',
    DEMO_MODE: 'garage_pwa_demo_mode',
    AVG_KPL_RANGE: 'garage_pwa_avg_kpl_range'
  };

  var EXPENSE_CATEGORIES = ['全部', '保養', '維修', '稅金', '保險', '停車/過路', '改裝/美容', '其他'];

  var REMINDER_TEMPLATES = [
    { item: '更換機油', intervalKm: 1000, intervalDays: 180 },
    { item: '更換齒輪油', intervalKm: 2000, intervalDays: 365 },
    { item: '空氣濾芯', intervalKm: 5000, intervalDays: 365 },
    { item: '火星塞', intervalKm: 10000, intervalDays: 730 },
    { item: '輪胎檢查/更換', intervalKm: 10000, intervalDays: 730 },
    { item: '汽車定期保養', intervalKm: 5000, intervalDays: 180 },
    { item: '煞車油', intervalKm: 20000, intervalDays: 730 }
  ];

  // ==================== 應用程式狀態 ====================
  var state = {
    gasUrl: '',
    isDemo: false,
    isSyncing: false,
    data: emptyData(),
    selectedVehicleId: '',
    activeTab: 'overview',
    activeSubtab: 'expenses',
    selectedExpCategory: '全部',
    avgKplRange: 'all',
    lastFuelInputs: [], // 用於智慧三選二：記錄最近手動輸入的兩個欄位名稱
    charts: {
      fuelTrend: null,
      monthlyCost: null,
      costBreakdown: null
    }
  };

  function emptyData() {
    return {
      settings: {
        garageName: '我的車庫',
        defaultCurrency: 'TWD',
        reminderWarnKm: 100,
        reminderWarnDays: 7
      },
      vehicles: [],
      fuelLogs: [],
      expenses: [],
      reminders: [],
      syncedAt: ''
    };
  }

  // ==================== DOM 快捷工具 ====================
  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(str) {
    return String(str === null || str === undefined ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function round2(num) {
    return Math.round((Number(num) + Number.EPSILON) * 100) / 100;
  }

  function toNumOrNull(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    var cleaned = String(val).replace(/,/g, '').trim();
    if (!cleaned) return null;
    var n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }

  function formatNumber(val, decimals) {
    var n = toNumOrNull(val);
    if (n === null) return '--';
    return n.toLocaleString('zh-TW', {
      minimumFractionDigits: decimals !== undefined ? decimals : 0,
      maximumFractionDigits: decimals !== undefined ? decimals : 2
    });
  }

  function getCurrencySymbol() {
    var cur = String((state.data.settings && state.data.settings.defaultCurrency) || 'TWD').toUpperCase();
    if (cur === 'TWD' || cur === 'NT$' || cur === 'NTD') return '$';
    if (cur === 'USD') return 'US$';
    if (cur === 'JPY') return '¥';
    return cur + ' ';
  }

  function getCurrencyUnitLabel() {
    var cur = String((state.data.settings && state.data.settings.defaultCurrency) || 'TWD').toUpperCase();
    if (cur === 'TWD' || cur === 'NT$' || cur === 'NTD') return 'NT$';
    return cur;
  }

  function todayYmd() {
    var d = new Date();
    return formatDateObj(d);
  }

  function formatDateObj(d) {
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function addDaysYmd(baseYmd, days) {
    var d = parseYmdLocal(baseYmd);
    if (!d) return '';
    d.setDate(d.getDate() + Math.round(days));
    return formatDateObj(d);
  }

  function parseYmdLocal(str) {
    if (!str) return null;
    var m = String(str).trim().match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  }

  function diffDaysFromToday(targetDate) {
    var now = new Date();
    var todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    return Math.round((targetDate.getTime() - todayMidnight.getTime()) / 86400000);
  }

  function formatSyncedAt(iso) {
    if (!iso) return '尚未同步';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '已同步';
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    var ss = String(d.getSeconds()).padStart(2, '0');
    var mo = d.getMonth() + 1;
    var da = d.getDate();
    return '上次同步 ' + mo + '/' + da + ' ' + hh + ':' + mm + ':' + ss;
  }

  function generateId(prefix) {
    return prefix + '-' + Math.random().toString(36).slice(2, 10).toUpperCase();
  }

  function isValidGasUrl(url) {
    if (!url || typeof url !== 'string') return false;
    var trimmed = url.trim();
    if (!/^https:\/\/[^\s]+$/i.test(trimmed)) return false;
    return true;
  }

  function storageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function storageSet(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch (e) {}
  }

  function storageRemove(key) {
    try {
      localStorage.removeItem(key);
    } catch (e) {}
  }

  // ==================== Toast 通知 ====================
  function showToast(message, type) {
    var container = $('toast-container');
    if (!container) return;
    var el = document.createElement('div');
    el.className = 'toast ' + (type || 'info');
    el.textContent = message;
    container.appendChild(el);
    setTimeout(function () {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 260);
    }, 2800);
  }

  // ==================== 主題切換 ====================
  function getCurrentTheme() {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }

  function applyTheme(theme) {
    var t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = t;
    storageSet(STORAGE_KEYS.THEME, t);

    var meta = $('meta-theme-color');
    if (meta) {
      meta.setAttribute('content', t === 'light' ? '#f2f5f9' : '#0e1116');
    }

    var quickIcon = $('theme-quick-icon');
    if (quickIcon) quickIcon.textContent = t === 'light' ? '🌙' : '☀️';

    var labelText = $('theme-label-text');
    if (labelText) labelText.textContent = t === 'light' ? '淺色明亮模式' : '深色儀表板（預設）';

    var toggleBtn = $('btn-toggle-theme');
    if (toggleBtn) toggleBtn.textContent = t === 'light' ? '切換深色' : '切換淺色';

    // 主題切換後重繪圖表以適配文字與格線對比
    if (state.activeTab === 'overview' && $('app-shell') && !$('app-shell').classList.contains('hidden')) {
      renderCharts();
    }
  }

  // ==================== 展示假資料產生器（Demo Mode） ====================
  function buildDemoData() {
    var today = todayYmd();
    var v1 = 'VEH-DEMO-1';
    var v2 = 'VEH-DEMO-2';

    var raw = {
      settings: {
        garageName: '展示示範車庫',
        defaultCurrency: 'TWD',
        reminderWarnKm: 100,
        reminderWarnDays: 7
      },
      vehicles: [
        {
          vehicleId: v1,
          name: '範例機車 - 125cc',
          type: '機車',
          brand: '通勤速克達',
          plateNo: 'DEMO-125',
          fuelType: '92',
          tankCapacity: 6,
          currentOdometer: 12960,
          isActive: 'Y',
          note: '展示資料，可自由新增修改體驗'
        },
        {
          vehicleId: v2,
          name: '範例汽車 - 休旅車',
          type: '汽車',
          brand: '家用 SUV',
          plateNo: 'DEMO-888',
          fuelType: '95',
          tankCapacity: 55,
          currentOdometer: 45880,
          isActive: 'Y',
          note: '展示資料，可自由新增修改體驗'
        }
      ],
      fuelLogs: [
        // 機車加油（含正常加滿、未加滿暫存、漏記重置）
        { logId: 'FD-1', vehicleId: v1, date: addDaysYmd(today, -95), odometer: 11800, fuelType: '92', unitPrice: 28.5, liters: 4.10, totalCost: 116.85, isFullTank: 'Y', isMissedPrev: 'N', recordedBy: '示範帳號', note: '起始基準紀錄' },
        { logId: 'FD-2', vehicleId: v1, date: addDaysYmd(today, -80), odometer: 11972, fuelType: '92', unitPrice: 28.8, liters: 4.15, totalCost: 119.52, isFullTank: 'Y', isMissedPrev: 'N', recordedBy: '示範帳號', note: '' },
        { logId: 'FD-3', vehicleId: v1, date: addDaysYmd(today, -64), odometer: 12155, fuelType: '92', unitPrice: 29.1, liters: 4.22, totalCost: 122.80, isFullTank: 'Y', isMissedPrev: 'N', recordedBy: '家人', note: '順路加滿' },
        { logId: 'FD-4', vehicleId: v1, date: addDaysYmd(today, -50), odometer: 12280, fuelType: '92', unitPrice: 29.0, liters: 2.00, totalCost: 58.00, isFullTank: 'N', isMissedPrev: 'N', recordedBy: '示範帳號', note: '先加 58 元未加滿' },
        { logId: 'FD-5', vehicleId: v1, date: addDaysYmd(today, -38), odometer: 12412, fuelType: '92', unitPrice: 28.9, liters: 3.92, totalCost: 113.29, isFullTank: 'Y', isMissedPrev: 'N', recordedBy: '示範帳號', note: '合併上次未加滿計算' },
        { logId: 'FD-6', vehicleId: v1, date: addDaysYmd(today, -24), odometer: 12610, fuelType: '92', unitPrice: 29.3, liters: 4.35, totalCost: 127.46, isFullTank: 'Y', isMissedPrev: 'Y', recordedBy: '家人', note: '前一次忘記記，重置起點' },
        { logId: 'FD-7', vehicleId: v1, date: addDaysYmd(today, -12), odometer: 12788, fuelType: '92', unitPrice: 29.5, liters: 4.02, totalCost: 118.59, isFullTank: 'Y', isMissedPrev: 'N', recordedBy: '示範帳號', note: '' },
        { logId: 'FD-8', vehicleId: v1, date: addDaysYmd(today, -2), odometer: 12960, fuelType: '92', unitPrice: 29.2, liters: 3.85, totalCost: 112.42, isFullTank: 'Y', isMissedPrev: 'N', recordedBy: '示範帳號', note: '市區通勤為主' },

        // 汽車加油
        { logId: 'FC-1', vehicleId: v2, date: addDaysYmd(today, -88), odometer: 44120, fuelType: '95', unitPrice: 30.8, liters: 42.5, totalCost: 1309, isFullTank: 'Y', isMissedPrev: 'N', recordedBy: '老公', note: '基準紀錄' },
        { logId: 'FC-2', vehicleId: v2, date: addDaysYmd(today, -62), odometer: 44695, fuelType: '95', unitPrice: 31.1, liters: 41.2, totalCost: 1281.32, isFullTank: 'Y', isMissedPrev: 'N', recordedBy: '老婆', note: '高速居多' },
        { logId: 'FC-3', vehicleId: v2, date: addDaysYmd(today, -36), odometer: 45260, fuelType: '95', unitPrice: 30.9, liters: 44.0, totalCost: 1359.6, isFullTank: 'Y', isMissedPrev: 'N', recordedBy: '老公', note: '滿載出遊' },
        { logId: 'FC-4', vehicleId: v2, date: addDaysYmd(today, -9), odometer: 45880, fuelType: '95', unitPrice: 31.2, liters: 45.8, totalCost: 1428.96, isFullTank: 'Y', isMissedPrev: 'N', recordedBy: '老婆', note: '' }
      ],
      expenses: [
        { expId: 'ED-1', vehicleId: v1, date: addDaysYmd(today, -90), odometer: 11900, category: '保養', item: '更換機油＋齒輪油', cost: 450, shop: '社區機車行', recordedBy: '示範帳號', note: '' },
        { expId: 'ED-2', vehicleId: v1, date: addDaysYmd(today, -60), odometer: 12200, category: '保險', item: '機車強制險（2年）', cost: 1180, shop: '線上投保', recordedBy: '示範帳號', note: '' },
        { expId: 'ED-3', vehicleId: v1, date: addDaysYmd(today, -30), odometer: 12520, category: '維修', item: '更換後煞車皮', cost: 550, shop: '社區機車行', recordedBy: '家人', note: '' },
        { expId: 'ED-4', vehicleId: v1, date: addDaysYmd(today, -8), odometer: 12850, category: '停車/過路', item: '月租停車費', cost: 300, shop: '通勤停車場', recordedBy: '示範帳號', note: '' },

        { expId: 'EC-1', vehicleId: v2, date: addDaysYmd(today, -75), odometer: 44400, category: '保養', item: '45000km 定保換機油', cost: 3800, shop: '原廠服務廠', recordedBy: '老公', note: '' },
        { expId: 'EC-2', vehicleId: v2, date: addDaysYmd(today, -45), odometer: 45050, category: '稅金', item: '牌照稅 / 燃料費', cost: 7120, shop: '監理服務網', recordedBy: '老婆', note: '' },
        { expId: 'EC-3', vehicleId: v2, date: addDaysYmd(today, -15), odometer: 45700, category: '改裝/美容', item: '自助洗車打蠟', cost: 450, shop: '洗車場', recordedBy: '老公', note: '' }
      ],
      reminders: [
        // 涵蓋 紅燈(逾期) / 黃燈(即將到期) / 綠燈(正常)
        { ruleId: 'RD-1', vehicleId: v1, item: '更換機油', intervalKm: 1000, intervalDays: 180, lastOdometer: 11900, lastDate: addDaysYmd(today, -90), isActive: 'Y', note: '建議 10W-40 全合成' },
        { ruleId: 'RD-2', vehicleId: v1, item: '更換齒輪油', intervalKm: 2000, intervalDays: 95, lastOdometer: 11900, lastDate: addDaysYmd(today, -90), isActive: 'Y', note: '120cc 齒輪油' },
        { ruleId: 'RD-3', vehicleId: v1, item: '檢查空氣濾芯', intervalKm: 5000, intervalDays: 365, lastOdometer: 11000, lastDate: addDaysYmd(today, -120), isActive: 'Y', note: '依騎乘環境調整' },
        { ruleId: 'RC-1', vehicleId: v2, item: '汽車定期保養', intervalKm: 5000, intervalDays: 180, lastOdometer: 44400, lastDate: addDaysYmd(today, -75), isActive: 'Y', note: '每 5000km 或半年' },
        { ruleId: 'RC-2', vehicleId: v2, item: '輪胎對調與胎壓檢查', intervalKm: 10000, intervalDays: 180, lastOdometer: 36000, lastDate: addDaysYmd(today, -176), isActive: 'Y', note: '建議冷胎壓 34 psi' }
      ],
      syncedAt: new Date().toISOString()
    };

    recalcAllLocalVehicles(raw);
    return raw;
  }

  // ==================== 本地 Drivvo 油耗計算與里程同步（供 Demo 模式即時使用） ====================
  function recalcLocalVehicleFuel(dataObj, vehicleId) {
    var vid = String(vehicleId || '').trim();
    if (!vid) return;

    var logs = (dataObj.fuelLogs || []).filter(function (l) {
      return l.vehicleId === vid;
    });

    // 日期優先排序：先依 date 由舊到新；同日有效里程 (> 0) 排在前並由小到大；空白/<=0 排同日最後
    logs.sort(function (a, b) {
      var aDate = String(a.date || '').trim();
      var bDate = String(b.date || '').trim();
      if (aDate && !bDate) return -1;
      if (!aDate && bDate) return 1;
      if (aDate && bDate && aDate !== bDate) return aDate < bDate ? -1 : 1;
      var ao = toNumOrNull(a.odometer);
      var bo = toNumOrNull(b.odometer);
      var aValid = ao !== null && ao > 0;
      var bValid = bo !== null && bo > 0;
      if (aValid && !bValid) return -1;
      if (!aValid && bValid) return 1;
      if (aValid && bValid && ao !== bo) return ao - bo;
      if ((a.createdAt || '') !== (b.createdAt || '')) return (a.createdAt || '') < (b.createdAt || '') ? -1 : 1;
      return String(a.logId || '') < String(b.logId || '') ? -1 : 1;
    });

    var lastFullOdo = null;
    var pendingLiters = 0;
    var pendingCost = 0;

    logs.forEach(function (item) {
      var odo = toNumOrNull(item.odometer);
      var liters = toNumOrNull(item.liters) || 0;
      var cost = toNumOrNull(item.totalCost) || 0;
      var isFull = String(item.isFullTank || 'Y').toUpperCase() === 'Y';
      var isMissed = String(item.isMissedPrev || 'N').toUpperCase() === 'Y';

      item.tripDistance = '';
      item.kmPerLiter = '';
      item.costPerKm = '';

      if (odo === null || odo <= 0) {
        // 空白或無效里程：不算油耗並重置計算基準
        lastFullOdo = null;
        pendingLiters = 0;
        pendingCost = 0;
      } else if (isMissed) {
        pendingLiters = 0;
        pendingCost = 0;
        lastFullOdo = isFull ? odo : null;
      } else if (!isFull) {
        if (lastFullOdo !== null) {
          pendingLiters += liters;
          pendingCost += cost;
        }
      } else {
        if (lastFullOdo !== null) {
          var dist = round2(odo - lastFullOdo);
          var sumLiters = pendingLiters + liters;
          var sumCost = pendingCost + cost;
          if (dist > 0) {
            item.tripDistance = dist;
            item.kmPerLiter = sumLiters > 0 ? round2(dist / sumLiters) : '';
            item.costPerKm = round2(sumCost / dist);
          }
        }
        lastFullOdo = odo;
        pendingLiters = 0;
        pendingCost = 0;
      }
    });

    // 只從有效里程 (> 0) 中取最大值同步
    var maxOdo = null;
    logs.forEach(function (l) {
      var o = toNumOrNull(l.odometer);
      if (o !== null && o > 0 && (maxOdo === null || o > maxOdo)) maxOdo = o;
    });
    (dataObj.expenses || []).forEach(function (ex) {
      if (ex.vehicleId !== vid) return;
      var o = toNumOrNull(ex.odometer);
      if (o !== null && o > 0 && (maxOdo === null || o > maxOdo)) maxOdo = o;
    });

    if (maxOdo !== null) {
      var veh = (dataObj.vehicles || []).find(function (v) { return v.vehicleId === vid; });
      if (veh) veh.currentOdometer = round2(maxOdo);
    }
  }

  function recalcAllLocalVehicles(dataObj) {
    (dataObj.vehicles || []).forEach(function (v) {
      recalcLocalVehicleFuel(dataObj, v.vehicleId);
    });
  }

  function saveDemoData() {
    state.data.syncedAt = new Date().toISOString();
    storageSet(STORAGE_KEYS.DEMO_DATA, JSON.stringify(state.data));
  }

  // ==================== GAS API 通訊層 ====================
  function gasGetAllData(url) {
    var sep = url.indexOf('?') === -1 ? '?' : '&';
    return fetch(url + sep + 'action=getAllData&_t=' + Date.now(), {
      method: 'GET',
      redirect: 'follow',
      cache: 'no-store'
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (json) {
      if (!json || json.ok === false) {
        throw new Error((json && json.error) || 'GAS 回應格式錯誤');
      }
      return json;
    });
  }

  function gasPing(url) {
    var sep = url.indexOf('?') === -1 ? '?' : '&';
    return fetch(url + sep + 'action=ping&_t=' + Date.now(), {
      method: 'GET',
      redirect: 'follow',
      cache: 'no-store'
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  /**
   * 呼叫 GAS doPost：一律使用 Content-Type: text/plain;charset=utf-8 避開 CORS OPTIONS 預檢。
   */
  function gasPost(action, data) {
    return fetch(state.gasUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8'
      },
      body: JSON.stringify({
        action: action,
        data: data || {}
      })
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (json) {
      if (!json || json.ok === false) {
        throw new Error((json && json.error) || '寫入失敗');
      }
      return json;
    });
  }

  function applyServerData(payload) {
    var next = emptyData();
    next.settings = Object.assign({}, next.settings, payload.settings || {});
    next.vehicles = Array.isArray(payload.vehicles) ? payload.vehicles : [];
    next.fuelLogs = Array.isArray(payload.fuelLogs) ? payload.fuelLogs : [];
    next.expenses = Array.isArray(payload.expenses) ? payload.expenses : [];
    next.reminders = Array.isArray(payload.reminders) ? payload.reminders : [];
    next.syncedAt = payload.syncedAt || new Date().toISOString();

    state.data = next;
    ensureSelectedVehicle();
    storageSet(STORAGE_KEYS.CACHE, JSON.stringify(next));
  }

  function loadCacheAndRevalidate() {
    var cachedStr = storageGet(STORAGE_KEYS.CACHE);
    if (cachedStr) {
      try {
        var cached = JSON.parse(cachedStr);
        state.data = Object.assign(emptyData(), cached);
        ensureSelectedVehicle();
        renderAll();
      } catch (e) {}
    }
    return syncFromServer(false);
  }

  function syncFromServer(showSuccessToast) {
    if (state.isDemo) {
      saveDemoData();
      renderAll();
      if (showSuccessToast) showToast('展示資料已重新整理', 'ok');
      return Promise.resolve();
    }
    if (!state.gasUrl) return Promise.resolve();

    setSyncing(true);
    return gasGetAllData(state.gasUrl)
      .then(function (json) {
        applyServerData(json);
        renderAll();
        if (showSuccessToast) showToast('已與 Google 試算表同步完成', 'ok');
      })
      .catch(function (err) {
        console.error('Sync failed:', err);
        var syncEl = $('sync-status');
        if (syncEl) syncEl.textContent = '同步失敗：' + err.message;
        showToast('連線同步失敗：' + err.message, 'err');
      })
      .finally(function () {
        setSyncing(false);
      });
  }

  function setSyncing(flag) {
    state.isSyncing = flag;
    var icon = document.querySelector('#btn-sync .sync-icon');
    var status = $('sync-status');
    if (icon) icon.classList.toggle('spinning', flag);
    if (flag && status) status.textContent = '同步中...';
    if (!flag && status) {
      status.textContent = state.isDemo
        ? '展示體驗模式・本機即時計算'
        : formatSyncedAt(state.data.syncedAt);
    }
  }

  // ==================== 資料查詢與指標計算 ====================
  function getActiveVehicles() {
    return (state.data.vehicles || []).filter(function (v) {
      return String(v.isActive || 'Y').toUpperCase() === 'Y';
    });
  }

  function getSelectedVehicle() {
    var active = getActiveVehicles();
    if (!active.length) return null;
    return active.find(function (v) { return v.vehicleId === state.selectedVehicleId; }) || active[0];
  }

  function ensureSelectedVehicle() {
    var active = getActiveVehicles();
    if (!active.length) {
      state.selectedVehicleId = '';
      return;
    }
    var exists = active.some(function (v) { return v.vehicleId === state.selectedVehicleId; });
    if (!exists) {
      var savedId = storageGet(STORAGE_KEYS.SELECTED_VEHICLE);
      var savedExists = active.some(function (v) { return v.vehicleId === savedId; });
      state.selectedVehicleId = savedExists ? savedId : active[0].vehicleId;
    }
    storageSet(STORAGE_KEYS.SELECTED_VEHICLE, state.selectedVehicleId);
  }

  function getVehicleFuelLogs(vehicleId) {
    return (state.data.fuelLogs || [])
      .filter(function (l) { return l.vehicleId === vehicleId; })
      .sort(function (a, b) {
        var aDate = String(a.date || '').trim();
        var bDate = String(b.date || '').trim();
        if (aDate && !bDate) return -1;
        if (!aDate && bDate) return 1;
        if (aDate && bDate && aDate !== bDate) return aDate < bDate ? -1 : 1;
        var ao = toNumOrNull(a.odometer);
        var bo = toNumOrNull(b.odometer);
        var aValid = ao !== null && ao > 0;
        var bValid = bo !== null && bo > 0;
        if (aValid && !bValid) return -1;
        if (!aValid && bValid) return 1;
        if (aValid && bValid && ao !== bo) return ao - bo;
        if ((a.createdAt || '') !== (b.createdAt || '')) return (a.createdAt || '') < (b.createdAt || '') ? -1 : 1;
        return String(a.logId || '') < String(b.logId || '') ? -1 : 1;
      });
  }

  function getVehicleExpenses(vehicleId) {
    return (state.data.expenses || [])
      .filter(function (e) { return e.vehicleId === vehicleId; })
      .sort(function (a, b) {
        var cmp = String(b.date || '').localeCompare(String(a.date || ''));
        if (cmp !== 0) return cmp;
        return (toNumOrNull(b.odometer) || 0) - (toNumOrNull(a.odometer) || 0);
      });
  }

  function getVehicleReminders(vehicleId) {
    return (state.data.reminders || []).filter(function (r) { return r.vehicleId === vehicleId; });
  }

  function getVehicleCurrentOdometer(vehicle) {
    if (!vehicle) return 0;
    var best = toNumOrNull(vehicle.currentOdometer) || 0;
    (state.data.fuelLogs || []).forEach(function (l) {
      if (l.vehicleId !== vehicle.vehicleId) return;
      var o = toNumOrNull(l.odometer);
      if (o !== null && o > best) best = o;
    });
    (state.data.expenses || []).forEach(function (ex) {
      if (ex.vehicleId !== vehicle.vehicleId) return;
      var o = toNumOrNull(ex.odometer);
      if (o !== null && o > best) best = o;
    });
    return round2(best);
  }

  function getAvgRangeStartDate(rangeKey, nowDate) {
    var now = nowDate ? new Date(nowDate.getTime()) : new Date();
    var today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    if (rangeKey === '3y') {
      today.setFullYear(today.getFullYear() - 3);
      return formatDateObj(today);
    }
    if (rangeKey === '1y') {
      today.setFullYear(today.getFullYear() - 1);
      return formatDateObj(today);
    }
    if (rangeKey === '6m') {
      today.setMonth(today.getMonth() - 6);
      return formatDateObj(today);
    }
    if (rangeKey === 'ytd') {
      return today.getFullYear() + '-01-01';
    }
    return ''; // 'all'
  }

  /**
   * 區間加權平均油耗：Σ tripDistance ÷ Σ (tripDistance / kmPerLiter)
   */
  function computeWeightedAvgKpl(logs, rangeKey, nowDate) {
    var startYmd = getAvgRangeStartDate(rangeKey || 'all', nowDate);
    var totalDist = 0;
    var totalLiters = 0;
    for (var i = 0; i < logs.length; i++) {
      var l = logs[i];
      var d = String(l.date || '').trim();
      if (startYmd && (!d || d < startYmd)) continue;
      var kpl = toNumOrNull(l.kmPerLiter);
      var dist = toNumOrNull(l.tripDistance);
      if (kpl !== null && kpl > 0 && dist !== null && dist > 0) {
        totalDist += dist;
        totalLiters += dist / kpl;
      }
    }
    if (totalDist <= 0 || totalLiters <= 0) return null;
    return round2(totalDist / totalLiters);
  }

  function computeVehicleKpis(vehicle) {
    var fuelLogs = getVehicleFuelLogs(vehicle.vehicleId);
    var expenses = getVehicleExpenses(vehicle.vehicleId);
    var currentOdo = getVehicleCurrentOdometer(vehicle);

    var validKplLogs = fuelLogs.filter(function (l) {
      var k = toNumOrNull(l.kmPerLiter);
      return k !== null && k > 0;
    });

    var allAvgKpl = computeWeightedAvgKpl(validKplLogs, 'all');
    if (allAvgKpl === null && validKplLogs.length > 0) {
      var sumKpl = validKplLogs.reduce(function (acc, l) { return acc + toNumOrNull(l.kmPerLiter); }, 0);
      allAvgKpl = round2(sumKpl / validKplLogs.length);
    }

    var rangeAvgKpl = computeWeightedAvgKpl(validKplLogs, state.avgKplRange || 'all');

    var latestKpl = null;
    var prevKpl = null;
    if (validKplLogs.length > 0) {
      latestKpl = toNumOrNull(validKplLogs[validKplLogs.length - 1].kmPerLiter);
      if (validKplLogs.length >= 2) {
        prevKpl = toNumOrNull(validKplLogs[validKplLogs.length - 2].kmPerLiter);
      }
    }

    var validCpkLogs = fuelLogs.filter(function (l) {
      var c = toNumOrNull(l.costPerKm);
      return c !== null && c >= 0;
    });
    var avgCostPerKm = null;
    if (validCpkLogs.length > 0) {
      var sumCpk = validCpkLogs.reduce(function (acc, l) { return acc + toNumOrNull(l.costPerKm); }, 0);
      avgCostPerKm = round2(sumCpk / validCpkLogs.length);
    }

    var totalFuelCost = fuelLogs.reduce(function (acc, l) { return acc + (toNumOrNull(l.totalCost) || 0); }, 0);
    var totalExpCost = expenses.reduce(function (acc, e) { return acc + (toNumOrNull(e.cost) || 0); }, 0);
    var totalAllCost = totalFuelCost + totalExpCost;

    // 總記錄行駛里程：只收集 > 0 的有效里程，避免 0 / 空白里程汙染區間
    var allOdos = [];
    fuelLogs.forEach(function (l) {
      var o = toNumOrNull(l.odometer);
      if (o !== null && o > 0) allOdos.push(o);
    });
    expenses.forEach(function (e) {
      var o = toNumOrNull(e.odometer);
      if (o !== null && o > 0) allOdos.push(o);
    });

    var totalDistance = 0;
    if (allOdos.length >= 2) {
      var minOdo = Math.min.apply(null, allOdos);
      var maxOdo = Math.max.apply(null, allOdos);
      totalDistance = Math.max(0, maxOdo - minOdo);
    }
    if (totalDistance <= 0) {
      totalDistance = fuelLogs.reduce(function (acc, l) {
        var td = toNumOrNull(l.tripDistance);
        return acc + (td !== null && td > 0 ? td : 0);
      }, 0);
    }

    var tcoPerKm = totalDistance > 0 ? round2(totalAllCost / totalDistance) : null;

    return {
      currentOdo: currentOdo,
      avgKpl: rangeAvgKpl !== null ? rangeAvgKpl : allAvgKpl,
      rangeAvgKpl: rangeAvgKpl,
      allAvgKpl: allAvgKpl,
      latestKpl: latestKpl,
      prevKpl: prevKpl,
      avgCostPerKm: avgCostPerKm,
      tcoPerKm: tcoPerKm,
      totalFuelCost: round2(totalFuelCost),
      totalExpCost: round2(totalExpCost),
      totalAllCost: round2(totalAllCost),
      totalDistance: round2(totalDistance),
      validKplLogs: validKplLogs
    };
  }

  /**
   * 雙重保養提醒狀態計算（里程與天數，任一先到即觸發紅／黃燈）。
   */
  function evaluateReminder(rule, currentOdo) {
    var warnKm = toNumOrNull(state.data.settings.reminderWarnKm);
    if (warnKm === null) warnKm = 100;
    var warnDays = toNumOrNull(state.data.settings.reminderWarnDays);
    if (warnDays === null) warnDays = 7;

    var intervalKm = toNumOrNull(rule.intervalKm);
    var intervalDays = toNumOrNull(rule.intervalDays);
    var lastOdo = toNumOrNull(rule.lastOdometer);
    var lastDateObj = parseYmdLocal(rule.lastDate);

    var remainKm = null;
    var kmProgress = null;
    var kmStatus = 'green';
    if (intervalKm !== null && intervalKm > 0 && lastOdo !== null) {
      var usedKm = currentOdo - lastOdo;
      remainKm = round2((lastOdo + intervalKm) - currentOdo);
      kmProgress = Math.max(0, Math.min(100, (usedKm / intervalKm) * 100));
      if (remainKm <= 0) kmStatus = 'red';
      else if (remainKm <= warnKm) kmStatus = 'yellow';
    }

    var remainDays = null;
    var daysProgress = null;
    var daysStatus = 'green';
    if (intervalDays !== null && intervalDays > 0 && lastDateObj) {
      var dueDate = new Date(lastDateObj.getTime());
      dueDate.setDate(dueDate.getDate() + Math.round(intervalDays));
      remainDays = diffDaysFromToday(dueDate);
      var usedDays = intervalDays - remainDays;
      daysProgress = Math.max(0, Math.min(100, (usedDays / intervalDays) * 100));
      if (remainDays <= 0) daysStatus = 'red';
      else if (remainDays <= warnDays) daysStatus = 'yellow';
    }

    var overallStatus = 'green';
    if (kmStatus === 'red' || daysStatus === 'red') overallStatus = 'red';
    else if (kmStatus === 'yellow' || daysStatus === 'yellow') overallStatus = 'yellow';

    var statusOrder = { red: 0, yellow: 1, green: 2 };
    return {
      rule: rule,
      status: overallStatus,
      order: statusOrder[overallStatus],
      remainKm: remainKm,
      kmProgress: kmProgress,
      kmStatus: kmStatus,
      remainDays: remainDays,
      daysProgress: daysProgress,
      daysStatus: daysStatus
    };
  }

  // ==================== 畫面總渲染 ====================
  function showOnboarding() {
    $('onboarding-view').classList.remove('hidden');
    $('app-shell').classList.add('hidden');
  }

  function showAppShell() {
    $('onboarding-view').classList.add('hidden');
    $('app-shell').classList.remove('hidden');
    $('demo-banner').classList.toggle('hidden', !state.isDemo);
  }

  function renderAll() {
    showAppShell();
    renderHeader();
    renderOverviewTab();
    renderFuelTab();
    renderMaintenanceTab();
    renderSettingsTab();
  }

  function renderHeader() {
    var garageName = (state.data.settings && state.data.settings.garageName) || '我的車庫';
    $('header-garage-name').textContent = garageName;
    document.title = garageName + '｜保養與油耗分析';

    var syncEl = $('sync-status');
    if (syncEl && !state.isSyncing) {
      syncEl.textContent = state.isDemo
        ? '展示體驗模式・本機即時計算'
        : formatSyncedAt(state.data.syncedAt);
    }

    var pillsWrap = $('vehicle-pills');
    var activeVehicles = getActiveVehicles();
    if (!activeVehicles.length) {
      pillsWrap.innerHTML = '<span class="chip-tag">尚未新增啟用車輛</span>';
      return;
    }

    pillsWrap.innerHTML = activeVehicles.map(function (v) {
      var icon = v.type === '汽車' ? '🚗' : '🏍️';
      var isActive = v.vehicleId === state.selectedVehicleId;
      return (
        '<button type="button" class="vehicle-pill' + (isActive ? ' active' : '') + '"' +
        ' data-vehicle-id="' + escapeHtml(v.vehicleId) + '" role="tab" aria-selected="' + isActive + '">' +
        '<span>' + icon + '</span>' +
        '<span>' + escapeHtml(v.name) + '</span>' +
        '</button>'
      );
    }).join('');
  }

  // -------------------- 分頁一：總覽與油耗分析 --------------------
  function renderOverviewTab() {
    var vehicle = getSelectedVehicle();
    if (!vehicle) {
      $('overview-no-vehicle').classList.remove('hidden');
      $('overview-content').classList.add('hidden');
      destroyCharts();
      return;
    }

    $('overview-no-vehicle').classList.add('hidden');
    $('overview-content').classList.remove('hidden');

    var kpi = computeVehicleKpis(vehicle);
    var sym = getCurrencySymbol();
    var unit = getCurrencyUnitLabel();

    $('kpi-odometer').textContent = formatNumber(kpi.currentOdo, 0);
    $('kpi-odometer-sub').textContent = vehicle.plateNo ? vehicle.plateNo : '有效紀錄最大值';

    // 主視覺：最近油耗 + 與前一次有效油耗比較說明
    $('kpi-latest-kpl').textContent = kpi.latestKpl !== null ? formatNumber(kpi.latestKpl, 2) : '--';
    var deltaEl = $('kpi-latest-kpl-delta');
    if (kpi.latestKpl !== null && kpi.prevKpl !== null) {
      var diff = round2(kpi.latestKpl - kpi.prevKpl);
      if (diff > 0) {
        deltaEl.innerHTML = '<span class="delta-up">▲ +' + formatNumber(diff, 2) + ' km/L（比前一次省油）</span>';
      } else if (diff < 0) {
        deltaEl.innerHTML = '<span class="delta-down">▼ ' + formatNumber(diff, 2) + ' km/L（比前一次耗油）</span>';
      } else {
        deltaEl.innerHTML = '<span class="delta-flat">— 0.00 km/L（與前一次相同）</span>';
      }
    } else if (kpi.latestKpl !== null) {
      deltaEl.textContent = '目前僅有 1 筆有效加滿油耗';
    } else {
      deltaEl.textContent = '尚無有效加滿區間';
    }

    // 副資訊：區間選單 + 加權平均油耗
    var rangeSel = $('kpi-avg-range');
    if (rangeSel) rangeSel.value = state.avgKplRange || 'all';
    $('kpi-avg-kpl').textContent = kpi.rangeAvgKpl !== null
      ? formatNumber(kpi.rangeAvgKpl, 2) + ' km/L'
      : '-- km/L';

    $('kpi-cost-per-km').textContent = kpi.avgCostPerKm !== null ? formatNumber(kpi.avgCostPerKm, 2) : '--';
    $('kpi-cost-per-km-unit').textContent = unit + '/km';
    $('kpi-cost-per-km-sub').textContent = '油錢平均';

    $('kpi-tco-per-km').textContent = kpi.tcoPerKm !== null ? formatNumber(kpi.tcoPerKm, 2) : '--';
    $('kpi-tco-per-km-unit').textContent = unit + '/km';
    $('kpi-tco-per-km-sub').textContent = kpi.totalDistance > 0
      ? '累積 ' + sym + formatNumber(kpi.totalAllCost, 0) + ' / ' + formatNumber(kpi.totalDistance, 0) + ' km'
      : '累積花費 ' + sym + formatNumber(kpi.totalAllCost, 0);

    $('chart-vehicle-badge').textContent = (vehicle.type === '汽車' ? '🚗 ' : '🏍️ ') + vehicle.name;
    $('chart-monthly-unit').textContent = (state.data.settings && state.data.settings.defaultCurrency) || 'TWD';
    $('chart-total-spend-badge').textContent = '總計 ' + sym + formatNumber(kpi.totalAllCost, 0);

    renderOverviewReminders(vehicle, kpi.currentOdo);
    if (state.activeTab === 'overview') {
      renderCharts();
    }
  }

  function renderOverviewReminders(vehicle, currentOdo) {
    var container = $('overview-reminders');
    var activeRules = getVehicleReminders(vehicle.vehicleId).filter(function (r) {
      return String(r.isActive || 'Y').toUpperCase() === 'Y';
    });

    if (!activeRules.length) {
      container.innerHTML =
        '<div class="empty-card">' +
        '<p>此車輛尚未設定啟用中的保養提醒規則。</p>' +
        '<button class="btn btn-sm btn-primary" type="button" data-action="open-add-rule">＋ 新增提醒規則</button>' +
        '</div>';
      return;
    }

    var evaluated = activeRules
      .map(function (r) { return evaluateReminder(r, currentOdo); })
      .sort(function (a, b) { return a.order - b.order; });

    container.innerHTML = evaluated.map(function (ev) {
      return buildReminderCardHtml(ev, true);
    }).join('');
  }

  function buildReminderCardHtml(ev, isOverview) {
    var r = ev.rule;
    var isActive = String(r.isActive || 'Y').toUpperCase() === 'Y';
    var cardStatus = isActive ? 'status-' + ev.status : 'status-muted';
    var badgeLabel = !isActive ? '已停用'
      : ev.status === 'red' ? '🔴 已逾期'
      : ev.status === 'yellow' ? '🟡 即將到期'
      : '🟢 正常';
    var badgeCls = !isActive ? 'muted' : ev.status;

    var progressHtml = '';
    if (ev.remainKm !== null) {
      var kmText = ev.remainKm <= 0
        ? '已超過 ' + formatNumber(Math.abs(ev.remainKm), 0) + ' km'
        : '還剩 ' + formatNumber(ev.remainKm, 0) + ' km';
      progressHtml +=
        '<div class="progress-row">' +
        '<div class="progress-label"><span>里程週期（每 ' + formatNumber(r.intervalKm, 0) + ' km）</span><span>' + kmText + '</span></div>' +
        '<div class="progress-track"><div class="progress-fill ' + ev.kmStatus + '" style="width:' + Math.round(ev.kmProgress) + '%"></div></div>' +
        '</div>';
    }
    if (ev.remainDays !== null) {
      var dayText = ev.remainDays <= 0
        ? '已逾期 ' + Math.abs(ev.remainDays) + ' 天'
        : '還剩 ' + ev.remainDays + ' 天';
      progressHtml +=
        '<div class="progress-row">' +
        '<div class="progress-label"><span>時間週期（每 ' + formatNumber(r.intervalDays, 0) + ' 天）</span><span>' + dayText + '</span></div>' +
        '<div class="progress-track"><div class="progress-fill ' + ev.daysStatus + '" style="width:' + Math.round(ev.daysProgress) + '%"></div></div>' +
        '</div>';
    }

    var metaParts = [];
    if (toNumOrNull(r.lastOdometer) !== null) metaParts.push('上次 ' + formatNumber(r.lastOdometer, 0) + ' km');
    if (r.lastDate) metaParts.push(r.lastDate);
    if (!progressHtml) metaParts.push('尚未設定完整基準里程/日期');

    var actionsHtml = '';
    if (isOverview) {
      actionsHtml =
        '<div class="reminder-actions">' +
        '<button type="button" class="btn btn-sm btn-primary" data-quick-done-rule="' + escapeHtml(r.ruleId) + '">✅ 我剛保養了</button>' +
        '</div>';
    } else {
      actionsHtml =
        '<div class="reminder-actions">' +
        '<button type="button" class="btn btn-xs btn-secondary" data-edit-rule="' + escapeHtml(r.ruleId) + '">編輯</button>' +
        '<button type="button" class="btn btn-xs btn-primary" data-quick-done-rule="' + escapeHtml(r.ruleId) + '">✅ 我剛保養了</button>' +
        '</div>';
    }

    return (
      '<article class="reminder-card ' + cardStatus + '">' +
      '<div class="reminder-top">' +
      '<div class="reminder-title-wrap">' +
      '<div class="reminder-name">' + escapeHtml(r.item) + '</div>' +
      '<div class="reminder-meta">' + escapeHtml(metaParts.join('・')) + (r.note ? '｜' + escapeHtml(r.note) : '') + '</div>' +
      '</div>' +
      '<span class="status-badge ' + badgeCls + '">' + badgeLabel + '</span>' +
      '</div>' +
      progressHtml +
      actionsHtml +
      '</article>'
    );
  }

  // -------------------- Chart.js 圖表繪製 --------------------
  function destroyCharts() {
    Object.keys(state.charts).forEach(function (k) {
      if (state.charts[k]) {
        state.charts[k].destroy();
        state.charts[k] = null;
      }
    });
  }

  function renderCharts() {
    destroyCharts();
    var vehicle = getSelectedVehicle();
    if (!vehicle || typeof window.Chart === 'undefined') return;

    var isLight = getCurrentTheme() === 'light';
    var tickColor = isLight ? '#475569' : '#94a3b8';
    var gridColor = isLight ? 'rgba(15, 23, 42, 0.08)' : 'rgba(148, 163, 184, 0.14)';
    var sym = getCurrencySymbol();

    var kpi = computeVehicleKpis(vehicle);
    var fuelLogs = getVehicleFuelLogs(vehicle.vehicleId);
    var expenses = getVehicleExpenses(vehicle.vehicleId);

    // 1. 油耗趨勢折線圖
    var validLogs = kpi.validKplLogs;
    var emptyFuelEl = $('empty-chart-fuel');
    if (validLogs.length < 2) {
      emptyFuelEl.classList.remove('hidden');
    } else {
      emptyFuelEl.classList.add('hidden');
      var labels = validLogs.map(function (l) { return (l.date || '').slice(5); });
      var values = validLogs.map(function (l) { return round2(toNumOrNull(l.kmPerLiter)); });
      var avgLine = values.map(function () { return kpi.avgKpl; });

      state.charts.fuelTrend = new window.Chart($('chart-fuel-trend'), {
        type: 'line',
        data: {
          labels: labels,
          datasets: [
            {
              label: '單次油耗 (km/L)',
              data: values,
              borderColor: isLight ? '#d97706' : '#f59e0b',
              backgroundColor: isLight ? 'rgba(217, 119, 6, 0.14)' : 'rgba(245, 158, 11, 0.16)',
              borderWidth: 2.5,
              pointRadius: 4,
              pointHoverRadius: 6,
              fill: true,
              tension: 0.28
            },
            {
              label: '平均值 (' + kpi.avgKpl + ' km/L)',
              data: avgLine,
              borderColor: isLight ? '#0284c7' : '#38bdf8',
              borderWidth: 1.8,
              borderDash: [6, 5],
              pointRadius: 0,
              fill: false
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { labels: { color: tickColor, boxWidth: 14, font: { size: 11 } } },
            tooltip: {
              callbacks: {
                label: function (ctx) { return ctx.dataset.label + ': ' + ctx.parsed.y + ' km/L'; }
              }
            }
          },
          scales: {
            x: { ticks: { color: tickColor, font: { size: 11 } }, grid: { color: gridColor } },
            y: { ticks: { color: tickColor, font: { size: 11 } }, grid: { color: gridColor }, beginAtZero: false }
          }
        }
      });
    }

    // 2. 月度養車花費長條圖 (Stacked Bar)
    var monthMap = {};
    fuelLogs.forEach(function (l) {
      var m = String(l.date || '').slice(0, 7);
      if (!m) return;
      if (!monthMap[m]) monthMap[m] = { fuel: 0, maint: 0, other: 0 };
      monthMap[m].fuel += toNumOrNull(l.totalCost) || 0;
    });
    expenses.forEach(function (ex) {
      var m = String(ex.date || '').slice(0, 7);
      if (!m) return;
      if (!monthMap[m]) monthMap[m] = { fuel: 0, maint: 0, other: 0 };
      var c = toNumOrNull(ex.cost) || 0;
      if (ex.category === '保養' || ex.category === '維修') monthMap[m].maint += c;
      else monthMap[m].other += c;
    });

    var months = Object.keys(monthMap).sort().slice(-12);
    var emptyMonthlyEl = $('empty-chart-monthly');
    if (!months.length) {
      emptyMonthlyEl.classList.remove('hidden');
    } else {
      emptyMonthlyEl.classList.add('hidden');
      state.charts.monthlyCost = new window.Chart($('chart-monthly-cost'), {
        type: 'bar',
        data: {
          labels: months.map(function (m) { return m.slice(2).replace('-', '/'); }),
          datasets: [
            {
              label: '加油',
              data: months.map(function (m) { return round2(monthMap[m].fuel); }),
              backgroundColor: isLight ? '#d97706' : '#f59e0b',
              borderRadius: 4
            },
            {
              label: '保養/維修',
              data: months.map(function (m) { return round2(monthMap[m].maint); }),
              backgroundColor: isLight ? '#0284c7' : '#38bdf8',
              borderRadius: 4
            },
            {
              label: '稅金/保險/其他',
              data: months.map(function (m) { return round2(monthMap[m].other); }),
              backgroundColor: isLight ? '#7c3aed' : '#a78bfa',
              borderRadius: 4
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { labels: { color: tickColor, boxWidth: 12, font: { size: 11 } } },
            tooltip: {
              callbacks: {
                label: function (ctx) { return ctx.dataset.label + ': ' + sym + formatNumber(ctx.parsed.y, 0); }
              }
            }
          },
          scales: {
            x: { stacked: true, ticks: { color: tickColor, font: { size: 11 } }, grid: { display: false } },
            y: { stacked: true, ticks: { color: tickColor, font: { size: 11 } }, grid: { color: gridColor } }
          }
        }
      });
    }

    // 3. 費用佔比圓餅圖 (Doughnut)
    var catTotals = {};
    if (kpi.totalFuelCost > 0) catTotals['加油'] = kpi.totalFuelCost;
    expenses.forEach(function (ex) {
      var cat = ex.category || '其他';
      var c = toNumOrNull(ex.cost) || 0;
      if (c > 0) catTotals[cat] = (catTotals[cat] || 0) + c;
    });

    var catKeys = Object.keys(catTotals);
    var emptyBreakEl = $('empty-chart-breakdown');
    if (!catKeys.length) {
      emptyBreakEl.classList.remove('hidden');
    } else {
      emptyBreakEl.classList.add('hidden');
      var palette = {
        '加油': '#f59e0b',
        '保養': '#38bdf8',
        '維修': '#ef4444',
        '稅金': '#a78bfa',
        '保險': '#22c55e',
        '停車/過路': '#14b8a6',
        '改裝/美容': '#ec4899',
        '其他': '#64748b'
      };
      state.charts.costBreakdown = new window.Chart($('chart-cost-breakdown'), {
        type: 'doughnut',
        data: {
          labels: catKeys,
          datasets: [{
            data: catKeys.map(function (k) { return round2(catTotals[k]); }),
            backgroundColor: catKeys.map(function (k) { return palette[k] || '#94a3b8'; }),
            borderColor: isLight ? '#ffffff' : '#161b22',
            borderWidth: 2
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: '58%',
          plugins: {
            legend: { position: 'bottom', labels: { color: tickColor, boxWidth: 11, padding: 10, font: { size: 11 } } },
            tooltip: {
              callbacks: {
                label: function (ctx) {
                  var total = ctx.dataset.data.reduce(function (a, b) { return a + b; }, 0);
                  var pct = total > 0 ? Math.round((ctx.parsed / total) * 1000) / 10 : 0;
                  return ctx.label + ': ' + sym + formatNumber(ctx.parsed, 0) + ' (' + pct + '%)';
                }
              }
            }
          }
        }
      });
    }
  }

  // -------------------- 分頁二：加油紀錄 --------------------
  function renderFuelTab() {
    var vehicle = getSelectedVehicle();
    var container = $('fuel-timeline');
    var sym = getCurrencySymbol();

    if (!vehicle) {
      $('fuel-stat-count').textContent = '0 筆';
      $('fuel-stat-liters').textContent = '0 L';
      $('fuel-stat-cost').textContent = sym + '0';
      container.innerHTML = '<div class="empty-card"><p>請先新增並選擇一台車輛。</p></div>';
      return;
    }

    var logs = getVehicleFuelLogs(vehicle.vehicleId).slice().reverse(); // 最新在最上方
    var totalLiters = logs.reduce(function (acc, l) { return acc + (toNumOrNull(l.liters) || 0); }, 0);
    var totalCost = logs.reduce(function (acc, l) { return acc + (toNumOrNull(l.totalCost) || 0); }, 0);

    $('fuel-stat-count').textContent = logs.length + ' 筆';
    $('fuel-stat-liters').textContent = formatNumber(totalLiters, 2) + ' L';
    $('fuel-stat-cost').textContent = sym + formatNumber(totalCost, 0);

    if (!logs.length) {
      container.innerHTML =
        '<div class="empty-card">' +
        '<div class="empty-emoji">⛽</div>' +
        '<h2>尚無加油紀錄</h2>' +
        '<p>點擊上方「＋ 記一筆加油」開始追蹤里程與真實油耗。</p>' +
        '</div>';
      return;
    }

    container.innerHTML = logs.map(function (l) {
      var isFull = String(l.isFullTank || 'Y').toUpperCase() === 'Y';
      var isMissed = String(l.isMissedPrev || 'N').toUpperCase() === 'Y';
      var odoNum = toNumOrNull(l.odometer);
      var hasValidOdo = odoNum !== null && odoNum > 0;
      var kpl = toNumOrNull(l.kmPerLiter);

      var badgeHtml = '';
      if (!hasValidOdo) {
        badgeHtml = '<span class="kpl-badge partial">僅計花費</span>';
      } else if (isMissed) {
        badgeHtml = '<span class="kpl-badge missed">重置起點</span>';
      } else if (!isFull) {
        badgeHtml = '<span class="kpl-badge partial">未加滿暫存</span>';
      } else if (kpl !== null && kpl > 0) {
        badgeHtml = '<span class="kpl-badge valid">' + formatNumber(kpl, 2) + ' km/L</span>';
      } else {
        badgeHtml = '<span class="kpl-badge partial">基準起點</span>';
      }

      var tripVal = toNumOrNull(l.tripDistance);
      var tripText = tripVal !== null && tripVal > 0 ? '+' + formatNumber(tripVal, 1) + ' km' : '--';
      var odoHtml = hasValidOdo
        ? '<strong>' + formatNumber(odoNum, 0) + '</strong> <span style="display:inline">' + tripText + '</span>'
        : '<span class="odo-missing">未填里程</span>';

      return (
        '<article class="fuel-card" data-edit-fuel="' + escapeHtml(l.logId) + '" role="button" tabindex="0">' +
        '<div class="fuel-card-top">' +
        '<div class="fuel-date-group">' +
        '<span class="record-date">' + escapeHtml(l.date) + '</span>' +
        (l.fuelType ? '<span class="chip-tag">' + escapeHtml(l.fuelType) + '</span>' : '') +
        (l.recordedBy ? '<span class="chip-tag chip-user">' + escapeHtml(l.recordedBy) + '</span>' : '') +
        '</div>' +
        badgeHtml +
        '</div>' +
        '<div class="fuel-metrics-row">' +
        '<div class="fuel-metric-cell"><span>總里程 / 區間</span>' + odoHtml + '</div>' +
        '<div class="fuel-metric-cell"><span>公升數</span><strong>' + formatNumber(l.liters, 2) + ' L</strong></div>' +
        '<div class="fuel-metric-cell"><span>單價 / 總額</span><strong>' + sym + formatNumber(l.totalCost, 0) + '</strong> <span style="display:inline">(' + sym + formatNumber(l.unitPrice, 2) + ')</span></div>' +
        '</div>' +
        (l.note ? '<div class="record-note">' + escapeHtml(l.note) + '</div>' : '') +
        '</article>'
      );
    }).join('');
  }

  // -------------------- 分頁三：保養與提醒 --------------------
  function renderMaintenanceTab() {
    var vehicle = getSelectedVehicle();
    renderExpenseCategoryChips();

    var expList = $('expense-list');
    var ruleList = $('rule-list');
    var sym = getCurrencySymbol();

    if (!vehicle) {
      $('expense-filtered-total').textContent = sym + '0';
      expList.innerHTML = '<div class="empty-card"><p>請先新增並選擇一台車輛。</p></div>';
      ruleList.innerHTML = '<div class="empty-card"><p>請先新增並選擇一台車輛。</p></div>';
      return;
    }

    // 子頁籤 1：支出紀錄
    var allExpenses = getVehicleExpenses(vehicle.vehicleId);
    var filtered = state.selectedExpCategory === '全部'
      ? allExpenses
      : allExpenses.filter(function (e) { return e.category === state.selectedExpCategory; });

    var subtotal = filtered.reduce(function (acc, e) { return acc + (toNumOrNull(e.cost) || 0); }, 0);
    $('expense-filtered-total').textContent = sym + formatNumber(subtotal, 0);

    if (!filtered.length) {
      expList.innerHTML = '<div class="empty-card"><p>目前篩選條件下尚無保養或支出紀錄。</p></div>';
    } else {
      expList.innerHTML = filtered.map(function (e) {
        return (
          '<article class="expense-card" data-edit-expense="' + escapeHtml(e.expId) + '" role="button" tabindex="0">' +
          '<div class="expense-card-top">' +
          '<div>' +
          '<div class="expense-title">' + escapeHtml(e.item) + '</div>' +
          '<div class="expense-subrow">' +
          '<span class="record-date">' + escapeHtml(e.date) + '</span>' +
          '<span class="chip-tag">' + escapeHtml(e.category || '其他') + '</span>' +
          (e.recordedBy ? '<span class="chip-tag chip-user">' + escapeHtml(e.recordedBy) + '</span>' : '') +
          '</div>' +
          '</div>' +
          '<div class="expense-cost">' + sym + formatNumber(e.cost, 0) + '</div>' +
          '</div>' +
          ((toNumOrNull(e.odometer) !== null || e.shop || e.note)
            ? '<div class="record-note">' +
              escapeHtml([
                toNumOrNull(e.odometer) !== null ? formatNumber(e.odometer, 0) + ' km' : '',
                e.shop || '',
                e.note || ''
              ].filter(Boolean).join(' ・ ')) +
              '</div>'
            : '') +
          '</article>'
        );
      }).join('');
    }

    // 子頁籤 2：提醒規則
    var currentOdo = getVehicleCurrentOdometer(vehicle);
    var rules = getVehicleReminders(vehicle.vehicleId);
    if (!rules.length) {
      ruleList.innerHTML =
        '<div class="empty-card">' +
        '<div class="empty-emoji">🔔</div>' +
        '<h2>尚無保養提醒規則</h2>' +
        '<p>新增機油、齒輪油、空濾或輪胎週期，里程或天數先到就提醒。</p>' +
        '</div>';
    } else {
      var evaluated = rules
        .map(function (r) { return evaluateReminder(r, currentOdo); })
        .sort(function (a, b) {
          var aOn = String(a.rule.isActive || 'Y').toUpperCase() === 'Y' ? 0 : 1;
          var bOn = String(b.rule.isActive || 'Y').toUpperCase() === 'Y' ? 0 : 1;
          if (aOn !== bOn) return aOn - bOn;
          return a.order - b.order;
        });
      ruleList.innerHTML = evaluated.map(function (ev) {
        return buildReminderCardHtml(ev, false);
      }).join('');
    }
  }

  function renderExpenseCategoryChips() {
    var wrap = $('expense-category-chips');
    wrap.innerHTML = EXPENSE_CATEGORIES.map(function (cat) {
      var active = state.selectedExpCategory === cat;
      return (
        '<button type="button" class="filter-chip' + (active ? ' active' : '') + '"' +
        ' data-exp-cat="' + escapeHtml(cat) + '">' + escapeHtml(cat) + '</button>'
      );
    }).join('');
  }

  // -------------------- 分頁四：設定 --------------------
  function renderSettingsTab() {
    $('setting-nickname').value = storageGet(STORAGE_KEYS.NICKNAME) || '';
    $('setting-gas-url').value = state.gasUrl || '';

    var s = state.data.settings || {};
    $('setting-garage-name').value = s.garageName || '我的車庫';
    $('setting-warn-km').value = s.reminderWarnKm !== undefined ? s.reminderWarnKm : 100;
    $('setting-warn-days').value = s.reminderWarnDays !== undefined ? s.reminderWarnDays : 7;
    $('setting-currency').value = s.defaultCurrency || 'TWD';

    var listWrap = $('settings-vehicle-list');
    var vehicles = state.data.vehicles || [];
    if (!vehicles.length) {
      listWrap.innerHTML = '<p class="field-hint">目前沒有車輛資料。</p>';
    } else {
      listWrap.innerHTML = vehicles.map(function (v) {
        var isActive = String(v.isActive || 'Y').toUpperCase() === 'Y';
        var icon = v.type === '汽車' ? '🚗' : '🏍️';
        var subParts = [
          v.fuelType ? v.fuelType : '',
          toNumOrNull(v.tankCapacity) !== null ? v.tankCapacity + 'L' : '',
          formatNumber(getVehicleCurrentOdometer(v), 0) + ' km',
          v.plateNo || ''
        ].filter(Boolean);
        return (
          '<div class="settings-vehicle-item' + (isActive ? '' : ' inactive') + '">' +
          '<div>' +
          '<div class="sv-name">' + icon + ' ' + escapeHtml(v.name) + (isActive ? '' : ' <span class="chip-tag">已停用</span>') + '</div>' +
          '<div class="sv-sub">' + escapeHtml(subParts.join(' ・ ')) + '</div>' +
          '</div>' +
          '<button type="button" class="btn btn-xs btn-secondary" data-edit-vehicle="' + escapeHtml(v.vehicleId) + '">編輯</button>' +
          '</div>'
        );
      }).join('');
    }
  }

  // ==================== Modal 開關與表單填值 ====================
  function openModal(modalId) {
    $('modal-backdrop').classList.remove('hidden');
    $('modal-backdrop').setAttribute('aria-hidden', 'false');
    document.querySelectorAll('.modal').forEach(function (m) {
      m.classList.toggle('hidden', m.id !== modalId);
    });
    document.body.style.overflow = 'hidden';
  }

  function closeModals() {
    if ((importState && importState.isImporting) || (jsonImportState && jsonImportState.isImporting)) {
      showToast('正在匯入資料中，請稍候完成', 'warn');
      return;
    }
    $('modal-backdrop').classList.add('hidden');
    $('modal-backdrop').setAttribute('aria-hidden', 'true');
    document.querySelectorAll('.modal').forEach(function (m) {
      m.classList.add('hidden');
    });
    document.body.style.overflow = '';
  }

  function populateVehicleSelect(selectEl, selectedId) {
    var vehicles = state.data.vehicles || [];
    selectEl.innerHTML = vehicles.map(function (v) {
      var icon = v.type === '汽車' ? '🚗 ' : '🏍️ ';
      var activeTag = String(v.isActive || 'Y').toUpperCase() === 'Y' ? '' : '（停用）';
      return '<option value="' + escapeHtml(v.vehicleId) + '"' +
        (v.vehicleId === selectedId ? ' selected' : '') + '>' +
        escapeHtml(icon + v.name + activeTag) + '</option>';
    }).join('');
  }

  function populateExpenseResetRuleSelect(vehicleId, selectedRuleId) {
    var sel = $('exp-reset-rule-id');
    var rules = getVehicleReminders(vehicleId).filter(function (r) {
      return String(r.isActive || 'Y').toUpperCase() === 'Y';
    });
    sel.innerHTML = '<option value="">不重置提醒規則</option>' + rules.map(function (r) {
      return '<option value="' + escapeHtml(r.ruleId) + '"' +
        (r.ruleId === selectedRuleId ? ' selected' : '') + '>' +
        escapeHtml('重置：' + r.item) + '</option>';
    }).join('');
  }

  // ---- 加油表單 Modal ----
  function openFuelModal(logId) {
    var vehicle = getSelectedVehicle();
    if (!vehicle && !logId) {
      showToast('請先新增一台車輛', 'warn');
      return;
    }

    state.lastFuelInputs = [];
    var existing = logId ? (state.data.fuelLogs || []).find(function (l) { return l.logId === logId; }) : null;

    $('modal-fuel-title').textContent = existing ? '編輯加油紀錄' : '記一筆加油';
    $('btn-delete-fuel').classList.toggle('hidden', !existing);
    $('fuel-log-id').value = existing ? existing.logId : '';

    var vid = existing ? existing.vehicleId : vehicle.vehicleId;
    populateVehicleSelect($('fuel-vehicle-id'), vid);

    if (existing) {
      $('fuel-date').value = existing.date || todayYmd();
      $('fuel-odometer').value = existing.odometer !== '' ? existing.odometer : '';
      $('fuel-type').value = existing.fuelType || '92';
      $('fuel-unit-price').value = existing.unitPrice !== '' ? existing.unitPrice : '';
      $('fuel-liters').value = existing.liters !== '' ? existing.liters : '';
      $('fuel-total-cost').value = existing.totalCost !== '' ? existing.totalCost : '';
      $('fuel-is-full').checked = String(existing.isFullTank || 'Y').toUpperCase() === 'Y';
      $('fuel-is-missed').checked = String(existing.isMissedPrev || 'N').toUpperCase() === 'Y';
      $('fuel-recorded-by').value = existing.recordedBy || '';
      $('fuel-note').value = existing.note || '';
    } else {
      var prevLogs = getVehicleFuelLogs(vid);
      var lastLog = prevLogs.length ? prevLogs[prevLogs.length - 1] : null;
      $('fuel-date').value = todayYmd();
      $('fuel-odometer').value = '';
      $('fuel-type').value = (vehicle && vehicle.fuelType) || '92';
      $('fuel-unit-price').value = lastLog && toNumOrNull(lastLog.unitPrice) !== null ? lastLog.unitPrice : '';
      if ($('fuel-unit-price').value !== '') state.lastFuelInputs.push('unitPrice');
      $('fuel-liters').value = '';
      $('fuel-total-cost').value = '';
      $('fuel-is-full').checked = true;
      $('fuel-is-missed').checked = false;
      $('fuel-recorded-by').value = storageGet(STORAGE_KEYS.NICKNAME) || '';
      $('fuel-note').value = '';
    }

    openModal('modal-fuel');
  }

  function handleFuelSmartCalc(changedField) {
    // 維護最近輸入的兩個欄位，自動推算第三個欄位
    state.lastFuelInputs = state.lastFuelInputs.filter(function (f) { return f !== changedField; });
    state.lastFuelInputs.push(changedField);
    if (state.lastFuelInputs.length > 2) state.lastFuelInputs.shift();

    if (state.lastFuelInputs.length < 2) return;

    var elPrice = $('fuel-unit-price');
    var elLiters = $('fuel-liters');
    var elTotal = $('fuel-total-cost');

    var p = toNumOrNull(elPrice.value);
    var l = toNumOrNull(elLiters.value);
    var t = toNumOrNull(elTotal.value);

    var hasP = state.lastFuelInputs.indexOf('unitPrice') !== -1;
    var hasL = state.lastFuelInputs.indexOf('liters') !== -1;
    var hasT = state.lastFuelInputs.indexOf('totalCost') !== -1;

    if (hasP && hasL && p !== null && l !== null) {
      elTotal.value = round2(p * l);
    } else if (hasP && hasT && p !== null && t !== null && p > 0) {
      elLiters.value = round2(t / p);
    } else if (hasL && hasT && l !== null && t !== null && l > 0) {
      elPrice.value = round2(t / l);
    }
  }

  // ---- 保養與支出 Modal ----
  function openExpenseModal(opts) {
    opts = opts || {};
    var vehicle = getSelectedVehicle();
    var existing = opts.expId
      ? (state.data.expenses || []).find(function (e) { return e.expId === opts.expId; })
      : null;

    if (!vehicle && !existing) {
      showToast('請先新增一台車輛', 'warn');
      return;
    }

    $('modal-expense-title').textContent = existing ? '編輯支出／保養' : (opts.resetRuleId ? '完成保養並記錄' : '新增支出／保養');
    $('btn-delete-expense').classList.toggle('hidden', !existing);
    $('exp-id').value = existing ? existing.expId : '';

    var vid = existing ? existing.vehicleId : (opts.vehicleId || vehicle.vehicleId);
    populateVehicleSelect($('exp-vehicle-id'), vid);

    if (existing) {
      $('exp-date').value = existing.date || todayYmd();
      $('exp-category').value = existing.category || '保養';
      $('exp-cost').value = existing.cost !== '' ? existing.cost : '';
      $('exp-item').value = existing.item || '';
      $('exp-odometer').value = existing.odometer !== '' ? existing.odometer : '';
      $('exp-shop').value = existing.shop || '';
      $('exp-recorded-by').value = existing.recordedBy || '';
      $('exp-note').value = existing.note || '';
      populateExpenseResetRuleSelect(vid, '');
    } else {
      var targetVeh = (state.data.vehicles || []).find(function (v) { return v.vehicleId === vid; });
      $('exp-date').value = todayYmd();
      $('exp-category').value = opts.category || '保養';
      $('exp-cost').value = '';
      $('exp-item').value = opts.item || '';
      $('exp-odometer').value = opts.resetRuleId && targetVeh ? getVehicleCurrentOdometer(targetVeh) : '';
      $('exp-shop').value = '';
      $('exp-recorded-by').value = storageGet(STORAGE_KEYS.NICKNAME) || '';
      $('exp-note').value = '';
      populateExpenseResetRuleSelect(vid, opts.resetRuleId || '');
    }

    openModal('modal-expense');
  }

  // ---- 提醒規則 Modal ----
  function openReminderModal(ruleId) {
    var vehicle = getSelectedVehicle();
    var existing = ruleId
      ? (state.data.reminders || []).find(function (r) { return r.ruleId === ruleId; })
      : null;

    if (!vehicle && !existing) {
      showToast('請先新增一台車輛', 'warn');
      return;
    }

    $('modal-reminder-title').textContent = existing ? '編輯保養提醒規則' : '新增保養提醒規則';
    $('btn-delete-reminder').classList.toggle('hidden', !existing);
    $('rem-id').value = existing ? existing.ruleId : '';

    var tplWrap = $('reminder-templates');
    tplWrap.classList.toggle('hidden', !!existing);
    if (!existing) {
      tplWrap.innerHTML = REMINDER_TEMPLATES.map(function (t, i) {
        return '<button type="button" class="template-chip" data-tpl-index="' + i + '">' + escapeHtml(t.item) + '</button>';
      }).join('');
    }

    var vid = existing ? existing.vehicleId : vehicle.vehicleId;
    populateVehicleSelect($('rem-vehicle-id'), vid);

    if (existing) {
      $('rem-item').value = existing.item || '';
      $('rem-interval-km').value = existing.intervalKm !== '' ? existing.intervalKm : '';
      $('rem-interval-days').value = existing.intervalDays !== '' ? existing.intervalDays : '';
      $('rem-last-odometer').value = existing.lastOdometer !== '' ? existing.lastOdometer : '';
      $('rem-last-date').value = existing.lastDate || '';
      $('rem-is-active').checked = String(existing.isActive || 'Y').toUpperCase() === 'Y';
      $('rem-note').value = existing.note || '';
    } else {
      $('rem-item').value = '';
      $('rem-interval-km').value = '';
      $('rem-interval-days').value = '';
      $('rem-last-odometer').value = getVehicleCurrentOdometer(vehicle);
      $('rem-last-date').value = todayYmd();
      $('rem-is-active').checked = true;
      $('rem-note').value = '';
    }

    openModal('modal-reminder');
  }

  // ---- 車輛管理 Modal ----
  function openVehicleModal(vehicleId) {
    var existing = vehicleId
      ? (state.data.vehicles || []).find(function (v) { return v.vehicleId === vehicleId; })
      : null;

    $('modal-vehicle-title').textContent = existing ? '編輯車輛資料' : '新增車輛';
    $('btn-delete-vehicle').classList.toggle('hidden', !existing);
    $('veh-id').value = existing ? existing.vehicleId : '';
    $('veh-name').value = existing ? (existing.name || '') : '';
    $('veh-type').value = existing ? (existing.type || '機車') : '機車';
    $('veh-fuel-type').value = existing ? (existing.fuelType || '92') : '92';
    $('veh-brand').value = existing ? (existing.brand || '') : '';
    $('veh-plate').value = existing ? (existing.plateNo || '') : '';
    $('veh-tank').value = existing && existing.tankCapacity !== '' ? existing.tankCapacity : '';
    $('veh-odometer').value = existing && existing.currentOdometer !== '' ? existing.currentOdometer : 0;
    $('veh-is-active').checked = existing ? String(existing.isActive || 'Y').toUpperCase() === 'Y' : true;
    $('veh-note').value = existing ? (existing.note || '') : '';

    openModal('modal-vehicle');
  }

  // ==================== 表單送出（支援 GAS API & Demo 本地模式） ====================
  function onSubmitFuel(e) {
    e.preventDefault();
    var btn = $('btn-submit-fuel');
    var payload = {
      logId: $('fuel-log-id').value.trim(),
      vehicleId: $('fuel-vehicle-id').value,
      date: $('fuel-date').value || todayYmd(),
      odometer: toNumOrNull($('fuel-odometer').value),
      fuelType: $('fuel-type').value,
      unitPrice: toNumOrNull($('fuel-unit-price').value),
      liters: toNumOrNull($('fuel-liters').value),
      totalCost: toNumOrNull($('fuel-total-cost').value),
      isFullTank: $('fuel-is-full').checked ? 'Y' : 'N',
      isMissedPrev: $('fuel-is-missed').checked ? 'Y' : 'N',
      recordedBy: $('fuel-recorded-by').value.trim(),
      note: $('fuel-note').value.trim()
    };

    if (!payload.vehicleId) { showToast('請選擇車輛', 'warn'); return; }
    if (payload.odometer !== null && payload.odometer < 0) { showToast('里程數不可為負數', 'warn'); return; }
    if (payload.odometer === null || payload.odometer <= 0) {
      payload.odometer = '';
    }

    // 確保前端也先補齊三選二缺漏欄位
    if (payload.totalCost === null && payload.unitPrice !== null && payload.liters !== null) {
      payload.totalCost = round2(payload.unitPrice * payload.liters);
    } else if (payload.liters === null && payload.totalCost !== null && payload.unitPrice !== null && payload.unitPrice > 0) {
      payload.liters = round2(payload.totalCost / payload.unitPrice);
    } else if (payload.unitPrice === null && payload.totalCost !== null && payload.liters !== null && payload.liters > 0) {
      payload.unitPrice = round2(payload.totalCost / payload.liters);
    }

    if (state.isDemo) {
      var oldVid = '';
      if (payload.logId) {
        var idx = state.data.fuelLogs.findIndex(function (l) { return l.logId === payload.logId; });
        if (idx !== -1) {
          oldVid = state.data.fuelLogs[idx].vehicleId;
          payload.createdAt = state.data.fuelLogs[idx].createdAt || new Date().toISOString();
          state.data.fuelLogs[idx] = payload;
        }
      } else {
        payload.logId = generateId('FUEL');
        payload.createdAt = new Date().toISOString();
        state.data.fuelLogs.push(payload);
      }
      if (oldVid && oldVid !== payload.vehicleId) recalcLocalVehicleFuel(state.data, oldVid);
      recalcLocalVehicleFuel(state.data, payload.vehicleId);
      saveDemoData();
      closeModals();
      renderAll();
      showToast('已儲存加油紀錄（展示模式）', 'ok');
      return;
    }

    btn.disabled = true;
    btn.textContent = '儲存並計算油耗中...';
    gasPost('saveFuelLog', payload)
      .then(function () {
        closeModals();
        showToast('已儲存並重算油耗', 'ok');
        return syncFromServer(false);
      })
      .catch(function (err) {
        showToast('儲存失敗：' + err.message, 'err');
      })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = '儲存加油紀錄';
      });
  }

  function onDeleteFuel() {
    var logId = $('fuel-log-id').value.trim();
    if (!logId || !confirm('確定要刪除這筆加油紀錄嗎？刪除後將自動重算該車油耗。')) return;

    if (state.isDemo) {
      var target = state.data.fuelLogs.find(function (l) { return l.logId === logId; });
      state.data.fuelLogs = state.data.fuelLogs.filter(function (l) { return l.logId !== logId; });
      if (target) recalcLocalVehicleFuel(state.data, target.vehicleId);
      saveDemoData();
      closeModals();
      renderAll();
      showToast('已刪除加油紀錄', 'ok');
      return;
    }

    gasPost('deleteFuelLog', { logId: logId })
      .then(function () {
        closeModals();
        showToast('已刪除並重算油耗', 'ok');
        return syncFromServer(false);
      })
      .catch(function (err) {
        showToast('刪除失敗：' + err.message, 'err');
      });
  }

  function onSubmitExpense(e) {
    e.preventDefault();
    var btn = $('btn-submit-expense');
    var payload = {
      expId: $('exp-id').value.trim(),
      vehicleId: $('exp-vehicle-id').value,
      date: $('exp-date').value || todayYmd(),
      category: $('exp-category').value,
      item: $('exp-item').value.trim(),
      cost: toNumOrNull($('exp-cost').value),
      odometer: toNumOrNull($('exp-odometer').value),
      shop: $('exp-shop').value.trim(),
      recordedBy: $('exp-recorded-by').value.trim(),
      note: $('exp-note').value.trim(),
      resetRuleId: $('exp-reset-rule-id').value
    };

    if (!payload.vehicleId) { showToast('請選擇車輛', 'warn'); return; }
    if (!payload.item) { showToast('請輸入項目名稱', 'warn'); return; }
    if (payload.cost === null || payload.cost < 0) { showToast('請輸入有效金額', 'warn'); return; }

    if (state.isDemo) {
      if (payload.expId) {
        var idx = state.data.expenses.findIndex(function (ex) { return ex.expId === payload.expId; });
        if (idx !== -1) state.data.expenses[idx] = Object.assign({}, state.data.expenses[idx], payload);
      } else {
        payload.expId = generateId('EXP');
        payload.createdAt = new Date().toISOString();
        state.data.expenses.push(Object.assign({}, payload));
      }
      if (payload.resetRuleId) {
        var rem = state.data.reminders.find(function (r) { return r.ruleId === payload.resetRuleId; });
        if (rem) {
          if (payload.odometer !== null) rem.lastOdometer = payload.odometer;
          if (payload.date) rem.lastDate = payload.date;
        }
      }
      recalcLocalVehicleFuel(state.data, payload.vehicleId);
      saveDemoData();
      closeModals();
      renderAll();
      showToast(payload.resetRuleId ? '已儲存並重置保養提醒' : '已儲存支出紀錄', 'ok');
      return;
    }

    btn.disabled = true;
    btn.textContent = '儲存中...';
    gasPost('saveExpense', payload)
      .then(function () {
        closeModals();
        showToast(payload.resetRuleId ? '已儲存並重置保養提醒' : '已儲存支出紀錄', 'ok');
        return syncFromServer(false);
      })
      .catch(function (err) {
        showToast('儲存失敗：' + err.message, 'err');
      })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = '儲存支出紀錄';
      });
  }

  function onDeleteExpense() {
    var expId = $('exp-id').value.trim();
    if (!expId || !confirm('確定要刪除這筆保養／支出紀錄嗎？')) return;

    if (state.isDemo) {
      var target = state.data.expenses.find(function (ex) { return ex.expId === expId; });
      state.data.expenses = state.data.expenses.filter(function (ex) { return ex.expId !== expId; });
      if (target) recalcLocalVehicleFuel(state.data, target.vehicleId);
      saveDemoData();
      closeModals();
      renderAll();
      showToast('已刪除支出紀錄', 'ok');
      return;
    }

    gasPost('deleteExpense', { expId: expId })
      .then(function () {
        closeModals();
        showToast('已刪除支出紀錄', 'ok');
        return syncFromServer(false);
      })
      .catch(function (err) {
        showToast('刪除失敗：' + err.message, 'err');
      });
  }

  function onSubmitReminder(e) {
    e.preventDefault();
    var btn = $('btn-submit-reminder');
    var payload = {
      ruleId: $('rem-id').value.trim(),
      vehicleId: $('rem-vehicle-id').value,
      item: $('rem-item').value.trim(),
      intervalKm: toNumOrNull($('rem-interval-km').value),
      intervalDays: toNumOrNull($('rem-interval-days').value),
      lastOdometer: toNumOrNull($('rem-last-odometer').value),
      lastDate: $('rem-last-date').value,
      isActive: $('rem-is-active').checked ? 'Y' : 'N',
      note: $('rem-note').value.trim()
    };

    if (!payload.vehicleId) { showToast('請選擇車輛', 'warn'); return; }
    if (!payload.item) { showToast('請輸入提醒項目名稱', 'warn'); return; }
    if (payload.intervalKm === null && payload.intervalDays === null) {
      showToast('里程與天數週期至少填寫一項', 'warn');
      return;
    }

    if (state.isDemo) {
      if (payload.ruleId) {
        var idx = state.data.reminders.findIndex(function (r) { return r.ruleId === payload.ruleId; });
        if (idx !== -1) state.data.reminders[idx] = payload;
      } else {
        payload.ruleId = generateId('REM');
        state.data.reminders.push(payload);
      }
      saveDemoData();
      closeModals();
      renderAll();
      showToast('已儲存提醒規則', 'ok');
      return;
    }

    btn.disabled = true;
    btn.textContent = '儲存中...';
    gasPost('saveReminder', payload)
      .then(function () {
        closeModals();
        showToast('已儲存提醒規則', 'ok');
        return syncFromServer(false);
      })
      .catch(function (err) {
        showToast('儲存失敗：' + err.message, 'err');
      })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = '儲存提醒規則';
      });
  }

  function onDeleteReminder() {
    var ruleId = $('rem-id').value.trim();
    if (!ruleId || !confirm('確定要刪除這條保養提醒規則嗎？')) return;

    if (state.isDemo) {
      state.data.reminders = state.data.reminders.filter(function (r) { return r.ruleId !== ruleId; });
      saveDemoData();
      closeModals();
      renderAll();
      showToast('已刪除提醒規則', 'ok');
      return;
    }

    gasPost('deleteReminder', { ruleId: ruleId })
      .then(function () {
        closeModals();
        showToast('已刪除提醒規則', 'ok');
        return syncFromServer(false);
      })
      .catch(function (err) {
        showToast('刪除失敗：' + err.message, 'err');
      });
  }

  function onSubmitVehicle(e) {
    e.preventDefault();
    var btn = $('btn-submit-vehicle');
    var payload = {
      vehicleId: $('veh-id').value.trim(),
      name: $('veh-name').value.trim(),
      type: $('veh-type').value,
      fuelType: $('veh-fuel-type').value,
      brand: $('veh-brand').value.trim(),
      plateNo: $('veh-plate').value.trim(),
      tankCapacity: toNumOrNull($('veh-tank').value),
      currentOdometer: toNumOrNull($('veh-odometer').value) || 0,
      isActive: $('veh-is-active').checked ? 'Y' : 'N',
      note: $('veh-note').value.trim()
    };

    if (!payload.name) { showToast('請輸入車輛名稱', 'warn'); return; }

    if (state.isDemo) {
      if (payload.vehicleId) {
        var idx = state.data.vehicles.findIndex(function (v) { return v.vehicleId === payload.vehicleId; });
        if (idx !== -1) state.data.vehicles[idx] = Object.assign({}, state.data.vehicles[idx], payload);
      } else {
        payload.vehicleId = generateId('VEH');
        state.data.vehicles.push(payload);
        if (payload.isActive === 'Y') state.selectedVehicleId = payload.vehicleId;
      }
      ensureSelectedVehicle();
      saveDemoData();
      closeModals();
      renderAll();
      showToast('已儲存車輛資料', 'ok');
      return;
    }

    btn.disabled = true;
    btn.textContent = '儲存中...';
    gasPost('saveVehicle', payload)
      .then(function (res) {
        if (!payload.vehicleId && res.vehicle && res.vehicle.vehicleId) {
          state.selectedVehicleId = res.vehicle.vehicleId;
          storageSet(STORAGE_KEYS.SELECTED_VEHICLE, state.selectedVehicleId);
        }
        closeModals();
        showToast('已儲存車輛資料', 'ok');
        return syncFromServer(false);
      })
      .catch(function (err) {
        showToast('儲存失敗：' + err.message, 'err');
      })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = '儲存車輛';
      });
  }

  function onDeleteVehicle() {
    var vehicleId = $('veh-id').value.trim();
    if (!vehicleId) return;
    var ok = confirm('確定要刪除此車輛嗎？\n\n點擊「確定」後將同時清除該車的加油、支出與提醒紀錄（若想保留歷史紀錄，建議改用「停用」開關）。');
    if (!ok) return;

    if (state.isDemo) {
      state.data.vehicles = state.data.vehicles.filter(function (v) { return v.vehicleId !== vehicleId; });
      state.data.fuelLogs = state.data.fuelLogs.filter(function (l) { return l.vehicleId !== vehicleId; });
      state.data.expenses = state.data.expenses.filter(function (ex) { return ex.vehicleId !== vehicleId; });
      state.data.reminders = state.data.reminders.filter(function (r) { return r.vehicleId !== vehicleId; });
      ensureSelectedVehicle();
      saveDemoData();
      closeModals();
      renderAll();
      showToast('已刪除車輛與關聯紀錄', 'ok');
      return;
    }

    gasPost('deleteVehicle', { vehicleId: vehicleId, cascade: true })
      .then(function () {
        closeModals();
        showToast('已刪除車輛與關聯紀錄', 'ok');
        return syncFromServer(false);
      })
      .catch(function (err) {
        showToast('刪除失敗：' + err.message, 'err');
      });
  }

  // ==================== 剪貼簿與備份 ====================
  function copyText(text, successMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text)
        .then(function () { showToast(successMsg, 'ok'); })
        .catch(function () { fallbackCopy(text, successMsg); });
    } else {
      fallbackCopy(text, successMsg);
    }
  }

  function fallbackCopy(text, successMsg) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(successMsg, 'ok');
    } catch (e) {
      showToast('複製失敗，請手動選取網址', 'err');
    }
    document.body.removeChild(ta);
  }

  function getCleanBaseUrl() {
    return window.location.origin + window.location.pathname;
  }

  function exportBackupJson() {
    var blob = new Blob([JSON.stringify(state.data, null, 2)], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'garage-backup-' + todayYmd().replace(/-/g, '') + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('已下載 JSON 備份檔', 'ok');
  }

  // ==================== 分頁切換 ====================
  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab-panel').forEach(function (el) {
      el.classList.toggle('active', el.id === 'tab-' + tabName);
    });
    document.querySelectorAll('.bottom-nav .nav-btn').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    if (tabName === 'overview') {
      renderCharts();
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function switchSubtab(subtabName) {
    state.activeSubtab = subtabName;
    document.querySelectorAll('.subtab-btn').forEach(function (btn) {
      var active = btn.dataset.subtab === subtabName;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    $('subpanel-expenses').classList.toggle('active', subtabName === 'expenses');
    $('subpanel-rules').classList.toggle('active', subtabName === 'rules');
  }

  // ==================== 事件綁定 ====================
  function bindEvents() {
    // 首次綁定畫面
    $('onboarding-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var url = $('onboarding-gas-url').value.trim();
      var errEl = $('onboarding-error');
      errEl.classList.add('hidden');
      if (!isValidGasUrl(url)) {
        errEl.textContent = '請貼上有效的 https:// GAS Web App 網址（通常以 /exec 結尾）。';
        errEl.classList.remove('hidden');
        return;
      }
      var btn = $('btn-onboarding-bind');
      btn.disabled = true;
      btn.textContent = '連線驗證中...';
      gasGetAllData(url)
        .then(function (json) {
          state.isDemo = false;
          state.gasUrl = url;
          storageSet(STORAGE_KEYS.GAS_URL, url);
          storageRemove(STORAGE_KEYS.DEMO_MODE);
          applyServerData(json);
          renderAll();
          showToast('綁定成功！已載入車庫資料', 'ok');
        })
        .catch(function (err) {
          errEl.textContent = '無法連線至此 GAS 網址：' + err.message + '（請確認部署權限為「所有人」）';
          errEl.classList.remove('hidden');
        })
        .finally(function () {
          btn.disabled = false;
          btn.textContent = '綁定並載入車庫';
        });
    });

    $('btn-enter-demo').addEventListener('click', enterDemoMode);
    $('btn-demo-bind').addEventListener('click', function () {
      switchTab('settings');
      $('setting-gas-url').focus();
    });

    // 頂部操作列
    $('btn-sync').addEventListener('click', function () { syncFromServer(true); });
    $('btn-theme-quick').addEventListener('click', function () {
      applyTheme(getCurrentTheme() === 'light' ? 'dark' : 'light');
    });
    $('btn-quick-add-vehicle').addEventListener('click', function () { openVehicleModal(''); });
    $('btn-settings-add-vehicle').addEventListener('click', function () { openVehicleModal(''); });

    // 車輛膠囊切換（事件委派）
    $('vehicle-pills').addEventListener('click', function (e) {
      var pill = e.target.closest('.vehicle-pill');
      if (!pill) return;
      state.selectedVehicleId = pill.dataset.vehicleId;
      storageSet(STORAGE_KEYS.SELECTED_VEHICLE, state.selectedVehicleId);
      renderAll();
    });

    // 底部導覽列
    document.querySelectorAll('.bottom-nav .nav-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        switchTab(btn.dataset.tab);
      });
    });

    // 子頁籤
    document.querySelectorAll('.subtab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        switchSubtab(btn.dataset.subtab);
      });
    });

    // 總覽快捷鈕
    $('btn-go-reminders').addEventListener('click', function () {
      switchTab('maintenance');
      switchSubtab('rules');
    });

    // 新增主按鈕
    $('btn-add-fuel').addEventListener('click', function () { openFuelModal(''); });
    $('btn-add-expense').addEventListener('click', function () { openExpenseModal({}); });
    $('btn-add-rule').addEventListener('click', function () { openReminderModal(''); });

    // 動態列表點擊委派（編輯、一鍵保養完成、分類篩選）
    document.addEventListener('click', function (e) {
      var openVehBtn = e.target.closest('[data-action="open-add-vehicle"]');
      if (openVehBtn) { openVehicleModal(''); return; }

      var openRuleBtn = e.target.closest('[data-action="open-add-rule"]');
      if (openRuleBtn) { openReminderModal(''); return; }

      var doneRuleBtn = e.target.closest('[data-quick-done-rule]');
      if (doneRuleBtn) {
        var rId = doneRuleBtn.dataset.quickDoneRule;
        var rule = (state.data.reminders || []).find(function (r) { return r.ruleId === rId; });
        if (rule) {
          openExpenseModal({
            vehicleId: rule.vehicleId,
            item: rule.item,
            category: '保養',
            resetRuleId: rule.ruleId
          });
        }
        return;
      }

      var editRuleBtn = e.target.closest('[data-edit-rule]');
      if (editRuleBtn) { openReminderModal(editRuleBtn.dataset.editRule); return; }

      var editFuelCard = e.target.closest('[data-edit-fuel]');
      if (editFuelCard) { openFuelModal(editFuelCard.dataset.editFuel); return; }

      var editExpCard = e.target.closest('[data-edit-expense]');
      if (editExpCard) { openExpenseModal({ expId: editExpCard.dataset.editExpense }); return; }

      var editVehBtn = e.target.closest('[data-edit-vehicle]');
      if (editVehBtn) { openVehicleModal(editVehBtn.dataset.editVehicle); return; }

      var catChip = e.target.closest('[data-exp-cat]');
      if (catChip) {
        state.selectedExpCategory = catChip.dataset.expCat;
        renderMaintenanceTab();
        return;
      }

      var tplChip = e.target.closest('[data-tpl-index]');
      if (tplChip) {
        var tpl = REMINDER_TEMPLATES[Number(tplChip.dataset.tplIndex)];
        if (tpl) {
          $('rem-item').value = tpl.item;
          $('rem-interval-km').value = tpl.intervalKm;
          $('rem-interval-days').value = tpl.intervalDays;
        }
        return;
      }

      if (e.target.closest('[data-close-modal]') || e.target === $('modal-backdrop')) {
        closeModals();
      }
    });

    // 加油智慧三選二
    ['unitPrice', 'liters', 'totalCost'].forEach(function (field) {
      var idMap = {
        unitPrice: 'fuel-unit-price',
        liters: 'fuel-liters',
        totalCost: 'fuel-total-cost'
      };
      $(idMap[field]).addEventListener('input', function () {
        handleFuelSmartCalc(field);
      });
    });

    // 支出表單切換車輛時同步更新可重置提醒規則清單
    $('exp-vehicle-id').addEventListener('change', function () {
      populateExpenseResetRuleSelect(this.value, '');
    });

    // 表單送出與刪除
    $('form-fuel').addEventListener('submit', onSubmitFuel);
    $('btn-delete-fuel').addEventListener('click', onDeleteFuel);

    $('form-expense').addEventListener('submit', onSubmitExpense);
    $('btn-delete-expense').addEventListener('click', onDeleteExpense);

    $('form-reminder').addEventListener('submit', onSubmitReminder);
    $('btn-delete-reminder').addEventListener('click', onDeleteReminder);

    $('form-vehicle').addEventListener('submit', onSubmitVehicle);
    $('btn-delete-vehicle').addEventListener('click', onDeleteVehicle);

    // 設定頁：暱稱
    $('btn-save-nickname').addEventListener('click', function () {
      var nick = $('setting-nickname').value.trim();
      storageSet(STORAGE_KEYS.NICKNAME, nick);
      showToast(nick ? '已儲存暱稱：' + nick : '已清除暱稱', 'ok');
    });

    // 設定頁：儲存並同步 GAS 網址
    $('btn-save-gas-url').addEventListener('click', function () {
      var url = $('setting-gas-url').value.trim();
      var hint = $('connection-test-msg');
      if (!isValidGasUrl(url)) {
        hint.className = 'inline-hint err';
        hint.textContent = '請輸入有效的 https:// GAS Web App 網址';
        hint.classList.remove('hidden');
        return;
      }
      hint.className = 'inline-hint';
      hint.textContent = '連線同步中...';
      hint.classList.remove('hidden');
      gasGetAllData(url)
        .then(function (json) {
          state.isDemo = false;
          state.gasUrl = url;
          storageSet(STORAGE_KEYS.GAS_URL, url);
          storageRemove(STORAGE_KEYS.DEMO_MODE);
          applyServerData(json);
          renderAll();
          hint.className = 'inline-hint ok';
          hint.textContent = '✅ 已成功綁定並同步 Google 試算表';
          showToast('已綁定並同步車庫資料', 'ok');
        })
        .catch(function (err) {
          hint.className = 'inline-hint err';
          hint.textContent = '❌ 連線失敗：' + err.message;
        });
    });

    // 設定頁：測試連線
    $('btn-test-gas').addEventListener('click', function () {
      var url = $('setting-gas-url').value.trim() || state.gasUrl;
      var hint = $('connection-test-msg');
      if (!isValidGasUrl(url)) {
        hint.className = 'inline-hint err';
        hint.textContent = '請先輸入有效的 GAS /exec 網址';
        hint.classList.remove('hidden');
        return;
      }
      hint.className = 'inline-hint';
      hint.textContent = '測試連線中...';
      hint.classList.remove('hidden');
      gasPing(url)
        .then(function (res) {
          if (res && res.ok) {
            hint.className = 'inline-hint ok';
            hint.textContent = '✅ API 連線正常（' + (res.status || 'ok') + '）';
          } else {
            throw new Error((res && res.error) || '回應異常');
          }
        })
        .catch(function (err) {
          hint.className = 'inline-hint err';
          hint.textContent = '❌ 連線失敗：' + err.message;
        });
    });

    // 設定頁：分享連結
    $('btn-copy-family-link').addEventListener('click', function () {
      var url = state.gasUrl || $('setting-gas-url').value.trim();
      if (!isValidGasUrl(url)) {
        showToast('請先綁定 GAS 網址後再複製共用連結', 'warn');
        return;
      }
      var shareUrl = getCleanBaseUrl() + '?gas=' + encodeURIComponent(url);
      copyText(shareUrl, '已複製家人共用連結！傳給對方點開即可免設定共用');
    });

    $('btn-copy-clean-link').addEventListener('click', function () {
      copyText(getCleanBaseUrl(), '已複製空白分享連結（不含個人試算表網址）');
    });

    // 設定頁：車庫全域設定
    $('btn-save-global-settings').addEventListener('click', function () {
      var newSettings = {
        garageName: $('setting-garage-name').value.trim() || '我的車庫',
        reminderWarnKm: toNumOrNull($('setting-warn-km').value),
        reminderWarnDays: toNumOrNull($('setting-warn-days').value),
        defaultCurrency: ($('setting-currency').value.trim() || 'TWD').toUpperCase()
      };
      if (newSettings.reminderWarnKm === null || newSettings.reminderWarnKm < 0) newSettings.reminderWarnKm = 100;
      if (newSettings.reminderWarnDays === null || newSettings.reminderWarnDays < 0) newSettings.reminderWarnDays = 7;

      if (state.isDemo) {
        state.data.settings = Object.assign({}, state.data.settings, newSettings);
        saveDemoData();
        renderAll();
        showToast('已更新車庫設定（展示模式）', 'ok');
        return;
      }

      gasPost('saveSettings', newSettings)
        .then(function () {
          state.data.settings = Object.assign({}, state.data.settings, newSettings);
          storageSet(STORAGE_KEYS.CACHE, JSON.stringify(state.data));
          renderAll();
          showToast('已同步儲存車庫設定', 'ok');
        })
        .catch(function (err) {
          showToast('儲存失敗：' + err.message, 'err');
        });
    });

    // 設定頁：外觀、備份與重設
    $('btn-toggle-theme').addEventListener('click', function () {
      applyTheme(getCurrentTheme() === 'light' ? 'dark' : 'light');
    });

    $('btn-export-json').addEventListener('click', exportBackupJson);
    $('btn-open-json-import').addEventListener('click', openJsonImportModal);
    $('btn-open-csv-import').addEventListener('click', openImportModal);
    $('btn-recalculate-all').addEventListener('click', handleRecalculateAllClick);

    // 總覽平均油耗區間切換
    $('kpi-avg-range').addEventListener('change', function () {
      state.avgKplRange = this.value || 'all';
      storageSet(STORAGE_KEYS.AVG_KPL_RANGE, state.avgKplRange);
      renderOverviewTab();
    });

    // 匯入精靈事件綁定
    bindImportEvents();
    bindJsonImportEvents();

    $('btn-reset-local').addEventListener('click', function () {
      if (!confirm('確定要清除本機快取與 GAS 連線綁定嗎？（不會刪除 Google 試算表內的任何資料）')) return;
      storageRemove(STORAGE_KEYS.GAS_URL);
      storageRemove(STORAGE_KEYS.CACHE);
      storageRemove(STORAGE_KEYS.DEMO_MODE);
      storageRemove(STORAGE_KEYS.DEMO_DATA);
      storageRemove(STORAGE_KEYS.SELECTED_VEHICLE);
      state.gasUrl = '';
      state.isDemo = false;
      state.data = emptyData();
      state.selectedVehicleId = '';
      destroyCharts();
      showOnboarding();
      showToast('已清除本機設定', 'ok');
    });

    // Esc 關閉彈窗
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('modal-backdrop').classList.contains('hidden')) {
        closeModals();
      }
    });
  }

  // ==================== CSV 匯入精靈（Drivvo / 機車小幫手） ====================
  var IMPORT_BATCH_SIZE = 40;

  var IMPORT_FIELD_DEFS = {
    fuel: [
      { key: 'date', label: '日期', required: true, aliases: ['date', '日期', '時間', '加油日期', 'datetime', 'data'] },
      { key: 'odometer', label: '總里程 (km)', required: true, aliases: ['odometer', '里程', '總里程', '公里數', '里程數', 'km', 'hodometro'] },
      { key: 'unitPrice', label: '單價 ($/L)', required: false, aliases: ['price', 'unit price', 'unitprice', '單價', '油價', '每公升單價'] },
      { key: 'liters', label: '公升數 (L)', required: false, aliases: ['volume', 'liters', 'liter', 'litres', '公升', '公升數', '油量', '量'] },
      { key: 'totalCost', label: '總金額 ($)', required: false, aliases: ['total', 'total cost', 'cost', 'amount', '總金額', '金額', '花費', '小計'] },
      { key: 'isFullTank', label: '是否加滿', required: false, aliases: ['full tank', 'full', 'tank full', '加滿', '是否加滿'] },
      { key: 'isMissedPrev', label: '是否漏記', required: false, aliases: ['missed previous', 'missed', '漏記', '是否漏記', '遺漏'] },
      { key: 'fuelType', label: '油品 / 能源', required: false, aliases: ['fuel type', 'fuel', '油品', '汽油', '種類'] },
      { key: 'note', label: '備註', required: false, aliases: ['notes', 'note', '備註', '說明', 'remark', 'memo', '加油站'] }
    ],
    expense: [
      { key: 'date', label: '日期', required: true, aliases: ['date', '日期', '時間', '保養日期', '消費日期', 'data'] },
      { key: 'odometer', label: '當時里程 (km)', required: false, aliases: ['odometer', '里程', '總里程', '公里數', '里程數', 'km'] },
      { key: 'item', label: '項目名稱', required: true, aliases: ['service', 'item', 'title', '項目', '保養項目', '名稱', '內容', 'type', '類別'] },
      { key: 'category', label: '類別', required: false, aliases: ['category', '類別', '分類', 'type', '類型'] },
      { key: 'cost', label: '金額 ($)', required: false, aliases: ['total', 'cost', 'amount', 'price', '總金額', '金額', '花費', '價格'] },
      { key: 'shop', label: '店家 / 地點', required: false, aliases: ['place', 'shop', 'location', 'vendor', '店家', '車行', '地點', '廠商'] },
      { key: 'note', label: '備註', required: false, aliases: ['notes', 'note', '備註', '說明', 'remark', 'memo'] }
    ]
  };

  var importState = {
    step: 1,
    vehicleId: '',
    importType: 'fuel',
    detectedFormat: '', // 'scooter_fuel' | 'scooter_maintain' | 'generic'
    fileName: '',
    rawBuffer: null,
    encodingMode: 'auto',
    detectedEncoding: '',
    sections: [],
    activeSectionIndex: 0,
    headers: [],
    rows: [],
    mapping: {},
    parsedRecords: [],
    isImporting: false
  };

  function decodeCsvBuffer(arrayBuffer, mode) {
    var bytes = new Uint8Array(arrayBuffer);
    if (mode === 'utf-8') {
      return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'UTF-8' };
    }
    if (mode === 'big5') {
      try {
        return { text: new TextDecoder('big5').decode(bytes), encoding: 'Big5' };
      } catch (e) {
        return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'UTF-8' };
      }
    }
    // 自動偵測：有 UTF-8 BOM 直接使用 UTF-8
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'UTF-8 (BOM)' };
    }
    // 嚴格嘗試 UTF-8，若含非 UTF-8 位元組（常見於 Big5）自動切換 Big5
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'UTF-8' };
    } catch (e) {
      try {
        return { text: new TextDecoder('big5').decode(bytes), encoding: 'Big5' };
      } catch (err2) {
        return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'UTF-8' };
      }
    }
  }

  function stripBom(str) {
    return String(str || '').replace(/^\uFEFF/, '');
  }

  function extractCsvSections(text) {
    var clean = stripBom(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    var lines = clean.split('\n');
    var sections = [];
    var currentName = '';
    var currentLines = [];
    var foundMarker = false;

    for (var i = 0; i < lines.length; i++) {
      var trimmed = lines[i].trim();
      if (/^##\s*\S/.test(trimmed)) {
        foundMarker = true;
        if (currentLines.length > 0 && currentName) {
          sections.push({ name: currentName, text: currentLines.join('\n') });
        }
        currentName = trimmed.replace(/^##\s*/, '').trim();
        currentLines = [];
      } else {
        currentLines.push(lines[i]);
      }
    }

    if (foundMarker) {
      if (currentLines.length > 0 && currentName) {
        sections.push({ name: currentName, text: currentLines.join('\n') });
      }
      return sections.filter(function (s) {
        return s.text.trim() !== '';
      });
    }

    return [{ name: '預設資料表', text: clean }];
  }

  function detectCsvDelimiter(firstLine) {
    var counts = { ',': 0, ';': 0, '\t': 0 };
    var inQuotes = false;
    for (var i = 0; i < firstLine.length; i++) {
      var ch = firstLine[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (!inQuotes && counts[ch] !== undefined) {
        counts[ch]++;
      }
    }
    var best = ',';
    if (counts[';'] > counts[best]) best = ';';
    if (counts['\t'] > counts[best]) best = '\t';
    return best;
  }

  function parseCsvText(text) {
    var clean = stripBom(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    var trimmed = clean.trim();
    if (!trimmed) return { headers: [], rows: [] };

    var firstLineEnd = trimmed.indexOf('\n');
    var firstLine = firstLineEnd === -1 ? trimmed : trimmed.slice(0, firstLineEnd);
    var delimiter = detectCsvDelimiter(firstLine);

    var matrix = [];
    var row = [];
    var field = '';
    var inQuotes = false;

    for (var i = 0; i < trimmed.length; i++) {
      var ch = trimmed[i];
      var next = trimmed[i + 1];

      if (inQuotes) {
        if (ch === '"' && next === '"') {
          field += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else {
        if (ch === '"' && field === '') {
          inQuotes = true;
        } else if (ch === delimiter) {
          row.push(field.trim());
          field = '';
        } else if (ch === '\n') {
          row.push(field.trim());
          if (row.some(function (c) { return c !== ''; })) {
            matrix.push(row);
          }
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
    }

    row.push(field.trim());
    if (row.some(function (c) { return c !== ''; })) {
      matrix.push(row);
    }

    if (matrix.length === 0) return { headers: [], rows: [] };

    var headers = matrix[0].map(function (h, idx) {
      return stripBom(h).trim() || ('欄位' + (idx + 1));
    });
    var rows = matrix.slice(1).map(function (r) {
      var normalized = new Array(headers.length);
      for (var c = 0; c < headers.length; c++) {
        normalized[c] = r[c] !== undefined ? r[c] : '';
      }
      return normalized;
    });

    return { headers: headers, rows: rows };
  }

  function normalizeHeaderToken(s) {
    return String(s || '').toLowerCase().replace(/[\s_\-()（）/\\]/g, '').trim();
  }

  function detectScooterCsvFormat(headers, importType) {
    var set = {};
    headers.forEach(function (h) {
      set[String(h || '').trim().toLowerCase()] = true;
    });
    if (set.dollar && set.km && set.liter && set.volume && set.date) {
      return 'scooter_fuel';
    }
    if (set.dollar && set.category && set.km && set.date && (set.brand || set.reminder || set.reminder_km || set.category_uuid)) {
      return 'scooter_maintain';
    }
    if (importType === 'fuel' && set.dollar && set.km && set.date && set.liter) {
      return 'scooter_fuel';
    }
    return 'generic';
  }

  function autoMapCsvHeaders(headers, importType) {
    var lowerIndex = {};
    headers.forEach(function (h, idx) {
      lowerIndex[String(h || '').trim().toLowerCase()] = idx;
    });

    // 專為機車小幫手 SQLite 匯出的 fuel_table.csv / maintain_table.csv 精準對應
    var fmt = detectScooterCsvFormat(headers, importType);
    if (fmt === 'scooter_fuel' && importType === 'fuel') {
      var fuelMap = {};
      if (lowerIndex.date !== undefined) fuelMap.date = lowerIndex.date;
      if (lowerIndex.km !== undefined) fuelMap.odometer = lowerIndex.km;
      if (lowerIndex.dollar !== undefined) fuelMap.totalCost = lowerIndex.dollar;
      if (lowerIndex.category !== undefined) fuelMap.fuelType = lowerIndex.category;
      if (lowerIndex.liter !== undefined) fuelMap.unitPrice = lowerIndex.liter;
      if (lowerIndex.volume !== undefined) fuelMap.liters = lowerIndex.volume;
      if (lowerIndex.note !== undefined) fuelMap.note = lowerIndex.note;
      return fuelMap;
    }

    if (fmt === 'scooter_maintain' && importType === 'expense') {
      var maintMap = {};
      if (lowerIndex.date !== undefined) maintMap.date = lowerIndex.date;
      if (lowerIndex.km !== undefined) maintMap.odometer = lowerIndex.km;
      if (lowerIndex.category !== undefined) maintMap.item = lowerIndex.category;
      if (lowerIndex.dollar !== undefined) maintMap.cost = lowerIndex.dollar;
      if (lowerIndex.brand !== undefined) maintMap.shop = lowerIndex.brand;
      if (lowerIndex.note !== undefined) maintMap.note = lowerIndex.note;
      return maintMap;
    }

    var defs = IMPORT_FIELD_DEFS[importType] || [];
    var normHeaders = headers.map(normalizeHeaderToken);
    var mapping = {};
    var usedIndices = {};

    // 第一輪：精準匹配（同義詞完全相等）
    defs.forEach(function (def) {
      var aliasNorms = def.aliases.map(normalizeHeaderToken);
      for (var i = 0; i < normHeaders.length; i++) {
        if (usedIndices[i] && def.key !== 'category') continue;
        if (aliasNorms.indexOf(normHeaders[i]) !== -1) {
          mapping[def.key] = i;
          usedIndices[i] = true;
          return;
        }
      }
    });

    // 第二輪：部分包含匹配（處理如 "Price (TWD)"、"總里程 (km)"、"Full tank (Y/N)"）
    defs.forEach(function (def) {
      if (mapping[def.key] !== undefined) return;
      var aliasNorms = def.aliases.map(normalizeHeaderToken);
      for (var i = 0; i < normHeaders.length; i++) {
        if (usedIndices[i] && def.key !== 'category') continue;
        var h = normHeaders[i];
        if (!h) continue;
        var matched = aliasNorms.some(function (a) {
          return a.length >= 2 && (h.indexOf(a) !== -1 || a.indexOf(h) !== -1);
        });
        if (matched) {
          mapping[def.key] = i;
          usedIndices[i] = true;
          return;
        }
      }
    });

    return mapping;
  }

  function detectSlashDateOrder(rows, dateColIdx) {
    if (dateColIdx === undefined || dateColIdx === null || dateColIdx < 0) return 'DMY';
    var dmyHits = 0;
    var mdyHits = 0;
    for (var i = 0; i < rows.length; i++) {
      var raw = String(rows[i][dateColIdx] || '').trim();
      var m = raw.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/);
      if (!m) continue;
      var a = Number(m[1]);
      var b = Number(m[2]);
      if (a > 12 && b <= 12) dmyHits++;
      else if (b > 12 && a <= 12) mdyHits++;
    }
    if (mdyHits > dmyHits) return 'MDY';
    return 'DMY';
  }

  function parseCsvDate(raw, slashOrder) {
    var s = String(raw || '').trim();
    if (!s) return '';

    // 0. Unix 時間戳（秒或毫秒，常見於 SQLite 匯出）
    if (/^\d{10,13}$/.test(s)) {
      var ts = Number(s);
      if (s.length === 10) ts *= 1000;
      var tsDate = new Date(ts);
      if (!isNaN(tsDate.getTime())) {
        return formatDateObj(tsDate);
      }
    }

    // 1. YYYY-MM-DD / YYYY/M/D / YYYY.M.D（可含時間）
    var mYmd = s.match(/^(\d{4})[-\/\.](\d{1,2})[-\/\.](\d{1,2})/);
    if (mYmd) {
      return formatYmdParts(Number(mYmd[1]), Number(mYmd[2]), Number(mYmd[3]));
    }

    // 2. 民國年（如 115/03/15）
    var mRoc = s.match(/^(\d{2,3})[-\/\.](\d{1,2})[-\/\.](\d{1,2})/);
    if (mRoc) {
      var rocYear = Number(mRoc[1]);
      if (rocYear >= 70 && rocYear <= 200) {
        return formatYmdParts(rocYear + 1911, Number(mRoc[2]), Number(mRoc[3]));
      }
    }

    // 3. DD/MM/YYYY 或 MM/DD/YYYY
    var mShort = s.match(/^(\d{1,2})[-\/\.](\d{1,2})[-\/\.](\d{4})/);
    if (mShort) {
      var p1 = Number(mShort[1]);
      var p2 = Number(mShort[2]);
      var yr = Number(mShort[3]);
      if (p1 > 12 && p2 <= 12) return formatYmdParts(yr, p2, p1);
      if (p2 > 12 && p1 <= 12) return formatYmdParts(yr, p1, p2);
      return slashOrder === 'MDY' ? formatYmdParts(yr, p1, p2) : formatYmdParts(yr, p2, p1);
    }

    // 4. 最後嘗試原生 Date.parse
    var parsed = new Date(s);
    if (!isNaN(parsed.getTime())) {
      return formatDateObj(parsed);
    }
    return '';
  }

  function formatYmdParts(y, m, d) {
    if (y < 1980 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return '';
    return y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  }

  function parseCsvNumber(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    var s = String(raw)
      .replace(/NT\$|TWD|USD|JPY|HKD|\$|¥|元|km|KM|公里|公升|L|l|,/g, '')
      .replace(/\s+/g, '')
      .trim();
    if (!s) return null;
    var match = s.match(/-?\d+(\.\d+)?/);
    if (!match) return null;
    var n = Number(match[0]);
    return Number.isFinite(n) ? n : null;
  }

  function parseCsvBoolYN(raw, defaultVal) {
    var s = String(raw === null || raw === undefined ? '' : raw).trim().toLowerCase();
    if (!s) return defaultVal;
    if (s === '1' || s === 'true' || s === 'yes' || s === 'y' || s === '是' || s === '有' || s === '加滿' || s === '滿') {
      return 'Y';
    }
    if (s === '0' || s === 'false' || s === 'no' || s === 'n' || s === '否' || s === '無' || s.indexOf('未') !== -1 || s.indexOf('沒') !== -1) {
      return 'N';
    }
    return defaultVal;
  }

  /**
   * 機車小幫手 maintain_table.csv 專用自動歸類規則。
   */
  function classifyScooterMaintainCategory(rawItem, note) {
    var item = String(rawItem || '').trim();
    var noteStr = String(note || '').trim();
    if (item === '停車費') return '停車/過路';
    if (item === '洗車') return '改裝/美容';
    if (item === '費用') {
      if (/保險|強制險/.test(noteStr)) return '保險';
      if (/稅/.test(noteStr)) return '稅金';
      return '其他';
    }
    return '保養';
  }

  function inferExpenseCategory(rawCat, rawItem, note) {
    var direct = String(rawCat || '').trim();
    var valid = ['保養', '維修', '稅金', '保險', '停車/過路', '改裝/美容', '其他'];
    if (valid.indexOf(direct) !== -1) return direct;

    var itemText = String(rawItem || '').trim();
    if (itemText === '停車費' || itemText === '洗車' || itemText === '費用') {
      return classifyScooterMaintainCategory(itemText, note);
    }

    var combined = (direct + ' ' + itemText + ' ' + String(note || '')).toLowerCase();
    if (/稅|tax|牌照|燃料/.test(combined)) return '稅金';
    if (/保險|insurance|強制險|任意險|第三責任/.test(combined)) return '保險';
    if (/停車|過路|park|toll|etag|通行/.test(combined)) return '停車/過路';
    if (/洗車|打蠟|美容|改裝|貼膜|wax|wash|polish/.test(combined)) return '改裝/美容';
    if (/維修|修理|爆胎|破胎|故障|斷|漏|repair|fix/.test(combined)) return '維修';
    if (/保養|機油|齒輪油|空濾|濾芯|火星塞|輪胎|皮帶|傳動|煞車皮|電瓶|定保|service|oil|maintenance|filter/.test(combined)) return '保養';
    return '其他';
  }

  /**
   * 機車小幫手 fuel_table.csv 智慧判斷單價 (liter) 與公升數 (volume)：
   * - 若偵測到 unitPrice < 15 && liters > 15，自動對調確保公升數與單價正確。
   * - 若公升數為空或 <= 0，自動以 totalCost / unitPrice 反推。
   * - 其餘缺漏欄位依三選二自動補齊。
   */
  function resolveSmartFuelNumbers(rawUnitPrice, rawLiters, rawTotalCost) {
    var unitPrice = rawUnitPrice;
    var liters = rawLiters;
    var totalCost = rawTotalCost;

    if (unitPrice !== null && liters !== null && unitPrice > 0 && liters > 0 && unitPrice < 15 && liters > 15) {
      var tmp = unitPrice;
      unitPrice = liters;
      liters = tmp;
    }

    if ((liters === null || liters <= 0) && totalCost !== null && unitPrice !== null && unitPrice > 0) {
      liters = round2(totalCost / unitPrice);
    } else if (totalCost === null && unitPrice !== null && liters !== null) {
      totalCost = round2(unitPrice * liters);
    } else if ((unitPrice === null || unitPrice <= 0) && totalCost !== null && liters !== null && liters > 0) {
      unitPrice = round2(totalCost / liters);
    }

    return {
      unitPrice: unitPrice !== null ? round2(unitPrice) : '',
      liters: liters !== null ? round2(liters) : '',
      totalCost: totalCost !== null ? round2(totalCost) : ''
    };
  }

  function normalizeFuelTypeValue(raw, fallback) {
    var s = String(raw || '').trim();
    if (!s) return fallback || '92';
    if (/98/.test(s)) return '98';
    if (/95/.test(s)) return '95';
    if (/92/.test(s)) return '92';
    if (/柴|diesel/i.test(s)) return '柴油';
    if (/電|ev|kwh|charge/i.test(s)) return '電車';
    return fallback || s;
  }

  function makeDuplicateKey(type, vehicleId, date, odometer, item) {
    var odoNum = toNumOrNull(odometer);
    if (type === 'fuel') {
      return vehicleId + '|' + (date || '') + '|' + (odoNum !== null ? round2(odoNum) : '');
    }
    if (odoNum !== null) {
      return vehicleId + '|' + (date || '') + '|' + round2(odoNum);
    }
    return vehicleId + '|' + (date || '') + '|NO_ODO|' + String(item || '').trim().toLowerCase();
  }

  function makeExpenseBatchDupKey(vehicleId, date, item, cost) {
    var c = toNumOrNull(cost);
    return vehicleId + '|' + (date || '') + '|' + String(item || '').trim() + '|' + round2(c !== null ? c : 0);
  }

  function buildImportPreview() {
    var type = importState.importType;
    var vehicleId = importState.vehicleId;
    var map = importState.mapping;
    var rows = importState.rows;
    var nickname = storageGet(STORAGE_KEYS.NICKNAME) || '';
    var targetVeh = (state.data.vehicles || []).find(function (v) { return v.vehicleId === vehicleId; });
    var defaultFuel = (targetVeh && targetVeh.fuelType) || '92';
    var slashOrder = detectSlashDateOrder(rows, map.date);
    var isScooterMaintain = importState.detectedFormat === 'scooter_maintain';

    // 建立現有紀錄防重複索引：
    // - 加油紀錄：vehicleId + date + odometer
    // - 保養與支出：vehicleId + date + item + cost
    var existingKeys = {};
    if (type === 'fuel') {
      (state.data.fuelLogs || []).forEach(function (l) {
        if (l.vehicleId !== vehicleId) return;
        existingKeys[makeDuplicateKey('fuel', vehicleId, l.date, l.odometer, '')] = true;
      });
    } else {
      (state.data.expenses || []).forEach(function (ex) {
        if (ex.vehicleId !== vehicleId) return;
        existingKeys[makeExpenseBatchDupKey(vehicleId, ex.date, ex.item, ex.cost)] = true;
      });
    }

    var seenInFile = {};
    var records = [];

    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var getCell = function (key) {
        var idx = map[key];
        return idx !== undefined && idx >= 0 && r[idx] !== undefined ? r[idx] : '';
      };

      var dateStr = parseCsvDate(getCell('date'), slashOrder);
      var odo = parseCsvNumber(getCell('odometer'));
      var note = String(getCell('note') || '').trim();

      if (type === 'fuel') {
        var smart = resolveSmartFuelNumbers(
          parseCsvNumber(getCell('unitPrice')),
          parseCsvNumber(getCell('liters')),
          parseCsvNumber(getCell('totalCost'))
        );

        var isFullTank = parseCsvBoolYN(getCell('isFullTank'), 'Y');
        var isMissedPrev = parseCsvBoolYN(getCell('isMissedPrev'), 'N');
        var fuelType = normalizeFuelTypeValue(getCell('fuelType'), defaultFuel);

        var isInvalid = !dateStr || odo === null || odo < 0;
        var dupKey = isInvalid ? '' : makeDuplicateKey('fuel', vehicleId, dateStr, odo, '');
        var isDup = !isInvalid && (Boolean(existingKeys[dupKey]) || Boolean(seenInFile[dupKey]));
        if (!isInvalid) seenInFile[dupKey] = true;

        records.push({
          rowNo: i + 2,
          isInvalid: isInvalid,
          isDuplicate: isDup,
          reason: !dateStr ? '日期無效' : (odo === null || odo < 0 ? '里程無效' : ''),
          data: {
            vehicleId: vehicleId,
            date: dateStr,
            odometer: odo !== null ? round2(odo) : '',
            fuelType: fuelType,
            unitPrice: smart.unitPrice,
            liters: smart.liters,
            totalCost: smart.totalCost,
            isFullTank: isFullTank,
            isMissedPrev: isMissedPrev,
            recordedBy: nickname,
            note: note
          }
        });
      } else {
        var rawItem = String(getCell('item') || '').trim();
        var rawCat = String(getCell('category') || '').trim();
        var itemName = rawItem || (rawCat ? rawCat : '');
        var category = isScooterMaintain && !rawCat
          ? classifyScooterMaintainCategory(itemName, note)
          : inferExpenseCategory(rawCat, itemName, note);
        var cost = parseCsvNumber(getCell('cost'));
        var roundedCost = round2(cost !== null && cost >= 0 ? cost : 0);
        var shop = String(getCell('shop') || '').trim();
        var safeOdo = odo !== null && odo >= 0 ? round2(odo) : 0;

        var isExpInvalid = !dateStr || !itemName;
        var expDupKey = isExpInvalid ? '' : makeExpenseBatchDupKey(vehicleId, dateStr, itemName, roundedCost);
        var isExpDup = !isExpInvalid && (Boolean(existingKeys[expDupKey]) || Boolean(seenInFile[expDupKey]));
        if (!isExpInvalid) seenInFile[expDupKey] = true;

        records.push({
          rowNo: i + 2,
          isInvalid: isExpInvalid,
          isDuplicate: isExpDup,
          reason: !dateStr ? '日期無效' : (!itemName ? '缺少項目' : ''),
          data: {
            vehicleId: vehicleId,
            date: dateStr,
            odometer: safeOdo,
            category: category,
            item: itemName,
            cost: roundedCost,
            shop: shop,
            recordedBy: nickname,
            note: note
          }
        });
      }
    }

    importState.parsedRecords = records;
  }

  function setImportStep(stepNum) {
    importState.step = stepNum;
    document.querySelectorAll('.wizard-step').forEach(function (el) {
      var s = Number(el.dataset.step);
      el.classList.toggle('active', s === stepNum);
      el.classList.toggle('done', s < stepNum);
    });
    for (var i = 1; i <= 3; i++) {
      $('import-step-' + i).classList.toggle('active', i === stepNum);
    }
    if (stepNum === 3) {
      buildImportPreview();
      renderImportPreview();
    }
  }

  function openImportModal() {
    var vehicles = state.data.vehicles || [];
    if (!vehicles.length) {
      showToast('請先新增至少一台車輛再匯入資料', 'warn');
      return;
    }

    importState.step = 1;
    importState.vehicleId = state.selectedVehicleId || vehicles[0].vehicleId;
    importState.importType = 'fuel';
    importState.detectedFormat = '';
    importState.fileName = '';
    importState.rawBuffer = null;
    importState.encodingMode = 'auto';
    importState.detectedEncoding = '';
    importState.sections = [];
    importState.activeSectionIndex = 0;
    importState.headers = [];
    importState.rows = [];
    importState.mapping = {};
    importState.parsedRecords = [];
    importState.isImporting = false;

    populateVehicleSelect($('import-vehicle-id'), importState.vehicleId);
    document.querySelectorAll('.import-type-card[data-import-type]').forEach(function (card) {
      card.classList.toggle('active', card.dataset.importType === 'fuel');
    });

    $('import-file-input').value = '';
    $('import-dropzone-title').textContent = '點擊選擇 .csv 檔案';
    $('import-file-meta').textContent = '支援 fuel_table.csv / maintain_table.csv（自動去除 BOM 並偵測編碼）';
    $('import-encoding-select').value = 'auto';
    $('import-format-badge').classList.add('hidden');
    $('import-scooter-hint').classList.add('hidden');
    $('import-section-row').classList.add('hidden');
    $('import-mapping-box').classList.add('hidden');
    $('btn-import-next-1').disabled = true;
    $('btn-import-next-2').disabled = true;
    $('import-progress-box').classList.add('hidden');
    $('btn-import-confirm').disabled = false;
    $('btn-import-prev-3').disabled = false;
    $('btn-import-close').disabled = false;

    setImportStep(1);
    openModal('modal-import');
  }

  function pickPreferredSectionIndex(sections, importType) {
    if (sections.length <= 1) return 0;
    var fuelRe = /refuel|fuel|abastec|加油/i;
    var expRe = /service|maint|expense|repair|保養|維修|支出|費用/i;
    var targetRe = importType === 'fuel' ? fuelRe : expRe;
    for (var i = 0; i < sections.length; i++) {
      if (targetRe.test(sections[i].name)) return i;
    }
    return 0;
  }

  function processImportBuffer() {
    if (!importState.rawBuffer) return;
    var decoded = decodeCsvBuffer(importState.rawBuffer, importState.encodingMode);
    importState.detectedEncoding = decoded.encoding;
    var sections = extractCsvSections(decoded.text);
    importState.sections = sections;
    importState.activeSectionIndex = pickPreferredSectionIndex(sections, importState.importType);

    var sectionRow = $('import-section-row');
    var sectionSel = $('import-section-select');
    if (sections.length > 1) {
      sectionSel.innerHTML = sections.map(function (sec, idx) {
        return '<option value="' + idx + '"' + (idx === importState.activeSectionIndex ? ' selected' : '') + '>' + escapeHtml(sec.name) + '</option>';
      }).join('');
      sectionRow.classList.remove('hidden');
    } else {
      sectionRow.classList.add('hidden');
    }

    parseActiveImportSection();
  }

  function parseActiveImportSection() {
    var sec = importState.sections[importState.activeSectionIndex];
    if (!sec) return;
    var parsed = parseCsvText(sec.text);
    importState.headers = parsed.headers;
    importState.rows = parsed.rows;
    importState.detectedFormat = detectScooterCsvFormat(parsed.headers, importState.importType);
    importState.mapping = autoMapCsvHeaders(parsed.headers, importState.importType);

    $('import-dropzone-title').textContent = importState.fileName || '已載入 CSV';
    $('import-file-meta').textContent =
      '編碼：' + importState.detectedEncoding +
      ' ・ 欄位：' + parsed.headers.length +
      ' ・ 資料列：' + parsed.rows.length + ' 筆';

    var badgeEl = $('import-format-badge');
    var hintEl = $('import-scooter-hint');
    if (importState.detectedFormat === 'scooter_fuel' && importState.importType === 'fuel') {
      badgeEl.textContent = '✅ 已偵測機車小幫手 fuel_table.csv 格式，已自動套用智慧對應';
      badgeEl.classList.remove('hidden');
      hintEl.textContent = '智慧校正：liter 對應單價、volume 對應公升數（若偵測到對調或 volume 為空會自動修正反推）；category 油品自動簡化為 92/95/98/柴油。';
      hintEl.classList.remove('hidden');
    } else if (importState.detectedFormat === 'scooter_maintain' && importState.importType === 'expense') {
      badgeEl.textContent = '✅ 已偵測機車小幫手 maintain_table.csv 格式，已自動套用類別歸類';
      badgeEl.classList.remove('hidden');
      hintEl.textContent = '自動歸類：停車費→停車/過路、洗車→改裝/美容、費用含保險→保險、含稅→稅金、其他費用→其他，其餘項目→保養；空里程補 0。';
      hintEl.classList.remove('hidden');
    } else {
      badgeEl.classList.add('hidden');
      hintEl.classList.add('hidden');
    }

    if (!parsed.headers.length || !parsed.rows.length) {
      $('import-mapping-box').classList.add('hidden');
      $('btn-import-next-1').disabled = true;
      $('btn-import-next-2').disabled = true;
      showToast('CSV 內未偵測到有效資料列，請確認編碼或區段', 'warn');
      return;
    }

    renderImportMapping();
    $('import-mapping-box').classList.remove('hidden');
    $('btn-import-next-1').disabled = false;
    $('btn-import-next-2').disabled = false;
  }

  function renderImportMapping() {
    var defs = IMPORT_FIELD_DEFS[importState.importType] || [];
    var sampleRow = importState.rows[0] || [];
    var wrap = $('import-mapping-list');

    wrap.innerHTML = defs.map(function (def) {
      var selectedIdx = importState.mapping[def.key];
      var optionsHtml = '<option value="-1">（不匯入此欄）</option>' + importState.headers.map(function (h, idx) {
        var sample = String(sampleRow[idx] || '').trim();
        var shortSample = sample.length > 16 ? sample.slice(0, 16) + '…' : sample;
        var label = h + (shortSample ? '  [例: ' + shortSample + ']' : '');
        return '<option value="' + idx + '"' + (idx === selectedIdx ? ' selected' : '') + '>' + escapeHtml(label) + '</option>';
      }).join('');

      return (
        '<div class="mapping-row">' +
        '<label for="map-field-' + escapeHtml(def.key) + '">' +
        escapeHtml(def.label) + (def.required ? ' <span class="req-star">*</span>' : '') +
        '</label>' +
        '<select id="map-field-' + escapeHtml(def.key) + '" class="input input-sm" data-map-key="' + escapeHtml(def.key) + '">' +
        optionsHtml +
        '</select>' +
        '</div>'
      );
    }).join('');
  }

  function getImportTargets() {
    return importState.parsedRecords.filter(function (rec) {
      return !rec.isInvalid && !rec.isDuplicate;
    });
  }

  function renderImportPreview() {
    var all = importState.parsedRecords;
    var dupCount = all.filter(function (r) { return !r.isInvalid && r.isDuplicate; }).length;
    var invalidCount = all.filter(function (r) { return r.isInvalid; }).length;
    var readyCount = getImportTargets().length;

    $('imp-stat-total').textContent = all.length;
    $('imp-stat-ready').textContent = readyCount;
    $('imp-stat-dup').textContent = dupCount;
    $('imp-stat-invalid').textContent = invalidCount;

    $('import-dup-rule-hint').textContent = importState.importType === 'fuel'
      ? '防重複規則：後端與前端自動比對相同「車輛＋日期＋里程」，重複資料將自動略過並只重算一次油耗。'
      : '防重複規則：後端與前端自動比對相同「車輛＋日期＋項目＋金額」，重複資料將自動略過。';

    var confirmBtn = $('btn-import-confirm');
    confirmBtn.disabled = readyCount === 0 || importState.isImporting;
    confirmBtn.textContent = readyCount > 0 ? ('確認批次匯入 ' + readyCount + ' 筆') : '無可匯入的新資料';

    var wrap = $('import-preview-wrap');
    if (!all.length) {
      wrap.innerHTML = '<div style="padding:14px;text-align:center;color:var(--text-muted);font-size:0.82rem">沒有可預覽的資料</div>';
      return;
    }

    var previewRows = all.slice(0, 5);
    var sym = getCurrencySymbol();

    if (importState.importType === 'fuel') {
      wrap.innerHTML =
        '<table class="preview-table">' +
        '<thead><tr><th>狀態</th><th>日期</th><th>里程</th><th>油品</th><th>單價</th><th>公升數</th><th>總金額</th></tr></thead>' +
        '<tbody>' +
        previewRows.map(function (rec) {
          var d = rec.data;
          var badge = rec.isInvalid
            ? '<span class="dup-tag invalid">' + escapeHtml(rec.reason || '無效') + '</span>'
            : rec.isDuplicate
              ? '<span class="dup-tag dup">重複</span>'
              : '<span class="dup-tag new">新增</span>';
          return (
            '<tr class="' + (rec.isDuplicate ? 'is-dup' : '') + '">' +
            '<td>' + badge + '</td>' +
            '<td>' + escapeHtml(d.date || '--') + '</td>' +
            '<td>' + (d.odometer !== '' ? formatNumber(d.odometer, 0) : '<span class="odo-missing">未填里程</span>') + '</td>' +
            '<td>' + escapeHtml(d.fuelType || '--') + '</td>' +
            '<td>' + (d.unitPrice !== '' ? sym + formatNumber(d.unitPrice, 2) : '--') + '</td>' +
            '<td>' + (d.liters !== '' ? formatNumber(d.liters, 2) : '--') + '</td>' +
            '<td>' + (d.totalCost !== '' ? sym + formatNumber(d.totalCost, 0) : '--') + '</td>' +
            '</tr>'
          );
        }).join('') +
        '</tbody></table>';
    } else {
      wrap.innerHTML =
        '<table class="preview-table">' +
        '<thead><tr><th>狀態</th><th>日期</th><th>里程</th><th>類別</th><th>項目</th><th>金額</th><th>店家</th></tr></thead>' +
        '<tbody>' +
        previewRows.map(function (rec) {
          var d = rec.data;
          var badge = rec.isInvalid
            ? '<span class="dup-tag invalid">' + escapeHtml(rec.reason || '無效') + '</span>'
            : rec.isDuplicate
              ? '<span class="dup-tag dup">重複</span>'
              : '<span class="dup-tag new">新增</span>';
          return (
            '<tr class="' + (rec.isDuplicate ? 'is-dup' : '') + '">' +
            '<td>' + badge + '</td>' +
            '<td>' + escapeHtml(d.date || '--') + '</td>' +
            '<td>' + (d.odometer !== '' ? formatNumber(d.odometer, 0) : '0') + '</td>' +
            '<td>' + escapeHtml(d.category) + '</td>' +
            '<td>' + escapeHtml(d.item || '--') + '</td>' +
            '<td>' + sym + formatNumber(d.cost, 0) + '</td>' +
            '<td>' + escapeHtml(d.shop || '--') + '</td>' +
            '</tr>'
          );
        }).join('') +
        '</tbody></table>';
    }
  }

  function updateImportProgress(done, total, labelText) {
    var pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    $('import-progress-box').classList.remove('hidden');
    $('import-progress-text').textContent = labelText || ('正在匯入 ' + done + ' / ' + total + ' 筆...');
    $('import-progress-pct').textContent = pct + '%';
    $('import-progress-fill').style.width = pct + '%';
  }

  /**
   * 共用批次匯入引擎（供 CSV 匯入與截圖/JSON 匯入共用）。
   * - 展示模式：分批寫入本地並重算油耗。
   * - 雲端模式：每批 40 筆呼叫 batchImport（最後一批觸發重算油耗）；若舊版 GAS 尚未支援則自動降級逐筆寫入。
   */
  function runBatchedImportToBackend(opts) {
    var targets = opts.targets || [];
    var total = targets.length;
    var vehicleId = opts.vehicleId;
    var importType = opts.importType;
    var onProgress = opts.onProgress || function () {};

    if (state.isDemo) {
      return new Promise(function (resolve) {
        var doneDemo = 0;
        var stepDemo = function () {
          var slice = targets.slice(doneDemo, doneDemo + IMPORT_BATCH_SIZE);
          slice.forEach(function (rec) {
            var copy = Object.assign({}, rec);
            copy.createdAt = new Date().toISOString();
            if (importType === 'fuel') {
              copy.logId = generateId('FUEL');
              state.data.fuelLogs.push(copy);
            } else {
              copy.expId = generateId('EXP');
              state.data.expenses.push(copy);
            }
          });
          doneDemo += slice.length;
          onProgress(doneDemo, total, '正在匯入 ' + doneDemo + ' / ' + total + ' 筆...');
          if (doneDemo < total) {
            setTimeout(stepDemo, 110);
          } else {
            recalcLocalVehicleFuel(state.data, vehicleId);
            saveDemoData();
            state.selectedVehicleId = vehicleId;
            storageSet(STORAGE_KEYS.SELECTED_VEHICLE, vehicleId);
            resolve({ importedCount: doneDemo, usedFallback: false, isDemo: true });
          }
        };
        stepDemo();
      });
    }

    var useFallbackSingle = false;
    var importedSoFar = 0;

    function runBatch(offset) {
      if (offset >= total) return Promise.resolve();
      var chunk = targets.slice(offset, offset + IMPORT_BATCH_SIZE);
      var isLast = offset + chunk.length >= total;
      return gasPost('batchImport', {
        importType: importType,
        vehicleId: vehicleId,
        records: chunk,
        recalculate: isLast
      }).then(function () {
        importedSoFar += chunk.length;
        onProgress(
          importedSoFar,
          total,
          isLast ? '正在重算歷史油耗與總里程...' : ('正在匯入 ' + importedSoFar + ' / ' + total + ' 筆...')
        );
        return runBatch(offset + chunk.length);
      }).catch(function (err) {
        if (offset === 0 && /batchImport/.test(String(err.message || ''))) {
          useFallbackSingle = true;
          return runSequential(0);
        }
        err.importedSoFar = importedSoFar;
        throw err;
      });
    }

    function runSequential(index) {
      if (index >= total) return Promise.resolve();
      var singleAction = importType === 'fuel' ? 'saveFuelLog' : 'saveExpense';
      return gasPost(singleAction, targets[index]).then(function () {
        importedSoFar++;
        onProgress(importedSoFar, total, '正在匯入 ' + importedSoFar + ' / ' + total + ' 筆（逐筆相容模式）...');
        return runSequential(index + 1);
      }).catch(function (err) {
        err.importedSoFar = importedSoFar;
        throw err;
      });
    }

    return runBatch(0).then(function () {
      onProgress(total, total, '正在同步最新油耗與統計...');
      state.selectedVehicleId = vehicleId;
      storageSet(STORAGE_KEYS.SELECTED_VEHICLE, vehicleId);
      return syncFromServer(false).then(function () {
        return { importedCount: importedSoFar, usedFallback: useFallbackSingle, isDemo: false };
      });
    });
  }

  function executeCsvImport() {
    if (importState.isImporting) return;
    var allValid = importState.parsedRecords.filter(function (r) { return !r.isInvalid; });
    if (!allValid.length) {
      showToast('目前沒有可匯入的有效資料', 'warn');
      return;
    }

    var targets = getImportTargets().map(function (r) { return r.data; });
    var localDupCount = allValid.length - targets.length;
    if (!targets.length) {
      showToast('所有資料皆已重複（略過重複 ' + localDupCount + ' 筆）', 'info');
      return;
    }

    var vehicleId = importState.vehicleId;
    var importType = importState.importType;
    var recordedBy = storageGet(STORAGE_KEYS.NICKNAME) || '';

    importState.isImporting = true;
    $('btn-import-confirm').disabled = true;
    $('btn-import-prev-3').disabled = true;
    $('btn-import-close').disabled = true;
    updateImportProgress(25, 100, '正在批次寫入 Google 試算表...');

    if (state.isDemo) {
      targets.forEach(function (rec) {
        var copy = Object.assign({}, rec);
        copy.createdAt = new Date().toISOString();
        if (importType === 'fuel') {
          copy.logId = generateId('FUEL');
          state.data.fuelLogs.push(copy);
        } else {
          copy.expId = generateId('EXP');
          state.data.expenses.push(copy);
        }
      });
      recalcLocalVehicleFuel(state.data, vehicleId);
      saveDemoData();
      state.selectedVehicleId = vehicleId;
      storageSet(STORAGE_KEYS.SELECTED_VEHICLE, vehicleId);
      updateImportProgress(100, 100, '匯入完成！');
      importState.isImporting = false;
      closeModals();
      renderAll();
      showToast('成功匯入 ' + targets.length + ' 筆、略過重複 ' + localDupCount + ' 筆', 'ok');
      return;
    }

    // 呼叫專用高速批次 API：batchImportFuelLogs / batchImportExpenses（單次 setValues + 後端防重複 + 單次重算）
    var actionName = importType === 'fuel' ? 'batchImportFuelLogs' : 'batchImportExpenses';
    var apiPayload = importType === 'fuel'
      ? { vehicleId: vehicleId, recordedBy: recordedBy, logs: targets }
      : { vehicleId: vehicleId, recordedBy: recordedBy, expenses: targets };

    gasPost(actionName, apiPayload)
      .then(function (res) {
        var added = Number(res.addedCount || 0);
        var serverSkipped = Number(res.skippedCount || 0);
        var totalSkipped = localDupCount + serverSkipped;
        updateImportProgress(100, 100, '正在同步最新車庫資料...');
        state.selectedVehicleId = vehicleId;
        storageSet(STORAGE_KEYS.SELECTED_VEHICLE, vehicleId);
        return syncFromServer(false).then(function () {
          importState.isImporting = false;
          closeModals();
          showToast('成功匯入 ' + added + ' 筆、略過重複 ' + totalSkipped + ' 筆', 'ok');
        });
      })
      .catch(function (err) {
        importState.isImporting = false;
        $('btn-import-confirm').disabled = false;
        $('btn-import-prev-3').disabled = false;
        $('btn-import-close').disabled = false;
        updateImportProgress(0, 100, '匯入失敗：' + err.message);
        showToast('匯入失敗：' + err.message, 'err');
      });
  }

  function bindImportEvents() {
    $('import-vehicle-id').addEventListener('change', function () {
      importState.vehicleId = this.value;
    });

    document.querySelectorAll('.import-type-card[data-import-type]').forEach(function (card) {
      card.addEventListener('click', function () {
        importState.importType = card.dataset.importType;
        document.querySelectorAll('.import-type-card[data-import-type]').forEach(function (c) {
          c.classList.toggle('active', c === card);
        });
        if (importState.rawBuffer) {
          processImportBuffer();
        }
      });
    });

    $('btn-import-next-1').addEventListener('click', function () {
      importState.vehicleId = $('import-vehicle-id').value;
      if (!importState.vehicleId) {
        showToast('請先選擇目標車輛', 'warn');
        return;
      }
      if (!importState.rows.length) {
        showToast('請先選擇 CSV 檔案', 'warn');
        return;
      }
      setImportStep(2);
    });

    $('import-file-input').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      importState.fileName = file.name;

      // 依檔名自動切換加油 / 保養卡片
      var lowerName = file.name.toLowerCase();
      if (/maintain|service|expense/.test(lowerName)) {
        importState.importType = 'expense';
      } else if (/fuel|refuel/.test(lowerName)) {
        importState.importType = 'fuel';
      }
      document.querySelectorAll('.import-type-card[data-import-type]').forEach(function (c) {
        c.classList.toggle('active', c.dataset.importType === importState.importType);
      });

      var reader = new FileReader();
      reader.onload = function (ev) {
        importState.rawBuffer = ev.target.result;
        processImportBuffer();
      };
      reader.onerror = function () {
        showToast('讀取檔案失敗，請重試', 'err');
      };
      reader.readAsArrayBuffer(file);
    });

    $('import-encoding-select').addEventListener('change', function () {
      importState.encodingMode = this.value;
      if (importState.rawBuffer) {
        processImportBuffer();
      }
    });

    $('import-section-select').addEventListener('change', function () {
      importState.activeSectionIndex = Number(this.value) || 0;
      parseActiveImportSection();
    });

    $('import-mapping-list').addEventListener('change', function (e) {
      var sel = e.target.closest('select[data-map-key]');
      if (!sel) return;
      var idx = Number(sel.value);
      if (idx >= 0) {
        importState.mapping[sel.dataset.mapKey] = idx;
      } else {
        delete importState.mapping[sel.dataset.mapKey];
      }
    });

    $('btn-import-prev-2').addEventListener('click', function () { setImportStep(1); });

    $('btn-import-next-2').addEventListener('click', function () {
      if (!importState.rows.length) {
        showToast('請先上傳 CSV 檔案', 'warn');
        return;
      }
      if (importState.mapping.date === undefined) {
        showToast('請先對應「日期」欄位', 'warn');
        return;
      }
      if (importState.importType === 'fuel' && importState.mapping.odometer === undefined) {
        showToast('請先對應「總里程」欄位', 'warn');
        return;
      }
      if (importState.importType === 'expense' && importState.mapping.item === undefined) {
        showToast('請先對應「項目名稱」欄位', 'warn');
        return;
      }
      setImportStep(3);
    });

    $('btn-import-prev-3').addEventListener('click', function () { setImportStep(2); });
    $('btn-import-confirm').addEventListener('click', executeCsvImport);
  }

  // ==================== 免付費搬家：截圖 / Gemini JSON 批次匯入 ====================
  var jsonImportState = {
    step: 1,
    vehicleId: '',
    importType: 'fuel',
    parsedRecords: [],
    skipDuplicates: true,
    isImporting: false
  };

  function getGeminiPrompt(importType) {
    if (importType === 'expense') {
      return [
        '請辨識我上傳的 Drivvo「保養／維修／費用」截圖，將畫面中所有紀錄整理成 **100% 合法的純 JSON 陣列**（不要加 `//` 註解或尾隨逗號），嚴格對應以下欄位：',
        '',
        '- `date`：日期，格式統一轉為 `YYYY-MM-DD`。',
        '- `odometer`：當時總里程數（純數字，去掉逗號與 `km`；若未顯示則填 `""`）。',
        '- `category`：分類，**只能**從以下 7 項中挑選最符合的填入：`"保養"`、`"維修"`、`"稅金"`、`"保險"`、`"停車/過路"`、`"改裝/美容"`、`"其他"`。',
        '- `item`：具體項目名稱（例如：`機油`、`輪胎`、`強制險`、`牌照稅`、`洗車`）。',
        '- `cost`：花費金額（純數字，去掉貨幣符號與逗號）。',
        '- `shop`：保養廠、車行或地點名稱（無則填 `""`）。',
        '- `note`：詳細備註內容（無則填 `""`）。',
        '',
        '**嚴格規則：**',
        '1. 若同一筆紀錄包含多個細項且有各自金額，可拆成多筆；若只有一筆總金額，請將細項寫在 `note` 中。',
        '2. 依日期由舊到新排序，並自動去除多張截圖重疊到的重複紀錄。',
        '3. 請直接輸出 ```json [ ... ] ``` 格式。'
      ].join('\n');
    }

    return [
      '請辨識我上傳的 Drivvo「加油紀錄」截圖，將畫面中所有加油明細整理成 **100% 合法的純 JSON 陣列**（不要加 `//` 註解或尾隨逗號），嚴格對應以下欄位：',
      '',
      '- `date`：日期，格式統一轉為 `YYYY-MM-DD`（若截圖沒顯示年份，請依時間順序合理推斷或標註）。',
      '- `odometer`：總里程數（純數字，去掉逗號與 `km`；若畫面未顯示里程則填 `""`）。',
      '- `fuelType`：油品，簡化為 `"92"`、`"95"`、`"98"`、`"柴油"` 或 `"電車"`（看不出則預設 `"95"`）。',
      '- `unitPrice`：每公升單價（數字，保留小數點後兩位；若畫面沒寫但有總金額與公升數，請自動用 `totalCost / liters` 算出）。',
      '- `liters`：加油公升數（數字，保留小數點後兩位；若畫面沒寫但有總金額與單價，請自動用 `totalCost / unitPrice` 算出）。',
      '- `totalCost`：本次加油總金額（數字）。',
      '- `isFullTank`：是否加滿，畫面有加滿標記或未特別標註未加滿時填 `"Y"`，明確標示未加滿／部分加油填 `"N"`。',
      '- `isMissedPrev`：是否漏記前一次，預設填 `"N"`；若畫面有標記漏記則填 `"Y"`。',
      '- `note`：備註或加油站名稱（無則填 `""`）。',
      '',
      '**嚴格規則：**',
      '1. 依日期由舊到新排序，並自動去除多張截圖重疊滑動到的重複紀錄。',
      '2. 禁止腦補畫面中不存在的數字。',
      '3. 請直接輸出 ```json [ ... ] ``` 格式。'
    ].join('\n');
  }

  function parseJsonLoose(candidate) {
    var s = String(candidate || '').trim();
    try {
      return JSON.parse(s);
    } catch (e) {
      // 移除尾逗號與 JS 風格單行註解後再重試一次
      var cleaned = s
        .replace(/,\s*([}\]])/g, '$1')
        .replace(/^\s*\/\/.*$/gm, '');
      return JSON.parse(cleaned);
    }
  }

  function unwrapJsonToArray(val) {
    if (Array.isArray(val)) return val;
    if (val && typeof val === 'object') {
      var listKey = ['records', 'data', 'items', 'fuelLogs', 'expenses', 'logs'].find(function (k) {
        return Array.isArray(val[k]);
      });
      if (listKey) return val[listKey];
      return [val];
    }
    return [];
  }

  function extractBalancedBracketArray(text) {
    var searchFrom = 0;
    while (searchFrom < text.length) {
      var start = text.indexOf('[', searchFrom);
      if (start === -1) break;
      var depth = 0;
      var inStr = false;
      var escaped = false;
      var endIdx = -1;
      for (var i = start; i < text.length; i++) {
        var ch = text[i];
        if (inStr) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inStr = false;
        } else {
          if (ch === '"') inStr = true;
          else if (ch === '[') depth++;
          else if (ch === ']') {
            depth--;
            if (depth === 0) {
              endIdx = i;
              break;
            }
          }
        }
      }
      if (endIdx !== -1) {
        var candidate = text.slice(start, endIdx + 1);
        try {
          var parsed = parseJsonLoose(candidate);
          if (Array.isArray(parsed)) return parsed;
        } catch (e) {
          // 前面可能是說明文字內的方括號，繼續尋找下一個 [
        }
      }
      searchFrom = start + 1;
    }
    return null;
  }

  /**
   * 從 AI 回覆文字自動擷取 ```json ... ``` 區塊（支援多段合併）或最外層 [ ... ]。
   */
  function extractJsonArrayFromText(rawText) {
    var text = String(rawText || '').trim();
    if (!text) {
      throw new Error('請先貼上 AI 回覆的 JSON 內容');
    }

    var fenceMatches = [];
    var fenceRe = /```(?:json|javascript|js)?\s*([\s\S]*?)```/gi;
    var m;
    while ((m = fenceRe.exec(text)) !== null) {
      if (m[1] && m[1].trim()) fenceMatches.push(m[1].trim());
    }

    if (fenceMatches.length > 0) {
      var combined = [];
      for (var i = 0; i < fenceMatches.length; i++) {
        var block = fenceMatches[i];
        var parsed = parseJsonLoose(block);
        combined = combined.concat(unwrapJsonToArray(parsed));
      }
      if (combined.length > 0) return combined;
    }

    // 無程式碼區塊時，依序嘗試所有成對的 [ ... ] 陣列（跳過文字說明中的方括號）
    var matchedArray = extractBalancedBracketArray(text);
    if (matchedArray !== null) {
      return unwrapJsonToArray(matchedArray);
    }

    // 最後 fallback：嘗試直接 parse 整段（支援單一物件或純 JSON）
    var direct = parseJsonLoose(text);
    var out = unwrapJsonToArray(direct);
    if (out.length > 0) return out;
    throw new Error('找不到有效的 JSON 陣列，請確認內容包含 [ ... ] 或 ```json ... ```');
  }

  function normalizeJsonImportRecords(rawItems) {
    var type = jsonImportState.importType;
    var vehicleId = jsonImportState.vehicleId;
    var nickname = storageGet(STORAGE_KEYS.NICKNAME) || '';
    var targetVeh = (state.data.vehicles || []).find(function (v) { return v.vehicleId === vehicleId; });
    var defaultFuel = (targetVeh && targetVeh.fuelType) || '92';

    var existingKeys = {};
    if (type === 'fuel') {
      (state.data.fuelLogs || []).forEach(function (l) {
        if (l.vehicleId !== vehicleId) return;
        existingKeys[makeDuplicateKey('fuel', vehicleId, l.date, l.odometer, '')] = true;
      });
    } else {
      (state.data.expenses || []).forEach(function (ex) {
        if (ex.vehicleId !== vehicleId) return;
        existingKeys[makeDuplicateKey('expense', vehicleId, ex.date, ex.odometer, ex.item)] = true;
      });
    }

    return rawItems.map(function (raw) {
      var obj = raw && typeof raw === 'object' ? raw : {};
      var dateStr = parseCsvDate(obj.date || obj.Date || '', 'DMY');
      var odo = parseCsvNumber(obj.odometer !== undefined ? obj.odometer : obj.Odometer);
      var note = String(obj.note !== undefined ? obj.note : (obj.notes || '')).trim();

      if (type === 'fuel') {
        var unitPrice = parseCsvNumber(obj.unitPrice !== undefined ? obj.unitPrice : obj.price);
        var liters = parseCsvNumber(obj.liters !== undefined ? obj.liters : obj.volume);
        var totalCost = parseCsvNumber(obj.totalCost !== undefined ? obj.totalCost : (obj.total !== undefined ? obj.total : obj.cost));

        if (totalCost === null && unitPrice !== null && liters !== null) {
          totalCost = round2(unitPrice * liters);
        } else if (liters === null && totalCost !== null && unitPrice !== null && unitPrice > 0) {
          liters = round2(totalCost / unitPrice);
        } else if (unitPrice === null && totalCost !== null && liters !== null && liters > 0) {
          unitPrice = round2(totalCost / liters);
        }

        var isFullTank = parseCsvBoolYN(obj.isFullTank !== undefined ? obj.isFullTank : obj.fullTank, 'Y');
        var isMissedPrev = parseCsvBoolYN(obj.isMissedPrev, 'N');
        var fuelType = normalizeFuelTypeValue(obj.fuelType, defaultFuel);
        var cleanOdo = (odo !== null && odo > 0) ? round2(odo) : '';
        var isInvalid = !dateStr || (odo !== null && odo < 0);

        return {
          isInvalid: isInvalid,
          isDuplicate: false,
          reason: !dateStr ? '日期無效' : (odo !== null && odo < 0 ? '里程無效' : ''),
          data: {
            vehicleId: vehicleId,
            date: dateStr,
            odometer: cleanOdo,
            fuelType: fuelType,
            unitPrice: unitPrice !== null ? round2(unitPrice) : '',
            liters: liters !== null ? round2(liters) : '',
            totalCost: totalCost !== null ? round2(totalCost) : '',
            isFullTank: isFullTank,
            isMissedPrev: isMissedPrev,
            recordedBy: nickname,
            note: note
          }
        };
      }

      var rawItem = String(obj.item !== undefined ? obj.item : (obj.service || '')).trim();
      var rawCat = String(obj.category || '').trim();
      var category = inferExpenseCategory(rawCat, rawItem);
      var itemName = rawItem || rawCat;
      var cost = parseCsvNumber(obj.cost !== undefined ? obj.cost : obj.total);
      var shop = String(obj.shop !== undefined ? obj.shop : (obj.place || '')).trim();
      var isExpInvalid = !dateStr || !itemName;

      return {
        isInvalid: isExpInvalid,
        isDuplicate: false,
        reason: !dateStr ? '日期無效' : (!itemName ? '缺少項目' : ''),
        data: {
          vehicleId: vehicleId,
          date: dateStr,
          odometer: odo !== null && odo >= 0 ? round2(odo) : '',
          category: category,
          item: itemName,
          cost: cost !== null && cost >= 0 ? round2(cost) : 0,
          shop: shop,
          recordedBy: nickname,
          note: note
        }
      };
    });
  }

  function makeFuelDedupKey(vehicleId, date, odometer, totalCost) {
    var odoNum = toNumOrNull(odometer);
    if (odoNum !== null && odoNum > 0) {
      return vehicleId + '|' + (date || '') + '|' + round2(odoNum);
    }
    var costNum = toNumOrNull(totalCost);
    return vehicleId + '|' + (date || '') + '|NO_ODO|' + round2(costNum !== null ? costNum : 0);
  }

  function refreshJsonDuplicateFlags() {
    var type = jsonImportState.importType;
    var vehicleId = jsonImportState.vehicleId;
    var existingKeys = {};
    if (type === 'fuel') {
      (state.data.fuelLogs || []).forEach(function (l) {
        if (l.vehicleId !== vehicleId) return;
        existingKeys[makeFuelDedupKey(vehicleId, l.date, l.odometer, l.totalCost)] = true;
      });
    } else {
      (state.data.expenses || []).forEach(function (ex) {
        if (ex.vehicleId !== vehicleId) return;
        existingKeys[makeDuplicateKey('expense', vehicleId, ex.date, ex.odometer, ex.item)] = true;
      });
    }

    var seen = {};
    jsonImportState.parsedRecords.forEach(function (rec) {
      if (rec.isInvalid) {
        rec.isDuplicate = false;
        return;
      }
      var key = type === 'fuel'
        ? makeFuelDedupKey(vehicleId, rec.data.date, rec.data.odometer, rec.data.totalCost)
        : makeDuplicateKey('expense', vehicleId, rec.data.date, rec.data.odometer, rec.data.item);
      rec.isDuplicate = Boolean(existingKeys[key]) || Boolean(seen[key]);
      seen[key] = true;
    });
  }

  function getJsonImportTargets() {
    return jsonImportState.parsedRecords.filter(function (rec) {
      if (rec.isInvalid) return false;
      if (jsonImportState.skipDuplicates && rec.isDuplicate) return false;
      return true;
    });
  }

  function setJsonImportStep(stepNum) {
    jsonImportState.step = stepNum;
    document.querySelectorAll('#json-wizard-steps .wizard-step').forEach(function (el) {
      var s = Number(el.dataset.jstep);
      el.classList.toggle('active', s === stepNum);
      el.classList.toggle('done', s < stepNum);
    });
    for (var i = 1; i <= 3; i++) {
      $('json-step-' + i).classList.toggle('active', i === stepNum);
    }
    if (stepNum === 2) {
      $('gemini-prompt-preview').textContent = getGeminiPrompt(jsonImportState.importType);
      $('json-parse-error').classList.add('hidden');
    } else if (stepNum === 3) {
      refreshJsonDuplicateFlags();
      renderJsonPreview();
    }
  }

  function openJsonImportModal() {
    var vehicles = state.data.vehicles || [];
    if (!vehicles.length) {
      showToast('請先新增至少一台車輛再匯入資料', 'warn');
      return;
    }

    jsonImportState.step = 1;
    jsonImportState.vehicleId = state.selectedVehicleId || vehicles[0].vehicleId;
    jsonImportState.importType = 'fuel';
    jsonImportState.parsedRecords = [];
    jsonImportState.skipDuplicates = true;
    jsonImportState.isImporting = false;

    populateVehicleSelect($('json-import-vehicle-id'), jsonImportState.vehicleId);
    document.querySelectorAll('.import-type-card[data-json-import-type]').forEach(function (card) {
      card.classList.toggle('active', card.dataset.jsonImportType === 'fuel');
    });

    $('json-import-textarea').value = '';
    $('json-parse-error').classList.add('hidden');
    $('json-skip-duplicates').checked = true;
    $('json-skip-duplicates').disabled = false;
    $('json-progress-box').classList.add('hidden');
    $('btn-json-confirm').disabled = false;
    $('btn-json-prev-3').disabled = false;
    $('btn-json-close').disabled = false;

    setJsonImportStep(1);
    openModal('modal-json-import');
  }

  function renderJsonPreview() {
    refreshJsonDuplicateFlags();
    var all = jsonImportState.parsedRecords;
    var dupCount = all.filter(function (r) { return !r.isInvalid && r.isDuplicate; }).length;
    var invalidCount = all.filter(function (r) { return r.isInvalid; }).length;
    var readyCount = getJsonImportTargets().length;

    $('jimp-stat-total').textContent = all.length;
    $('jimp-stat-ready').textContent = readyCount;
    $('jimp-stat-dup').textContent = dupCount;
    $('jimp-stat-invalid').textContent = invalidCount;

    var confirmBtn = $('btn-json-confirm');
    confirmBtn.disabled = readyCount === 0 || jsonImportState.isImporting;
    confirmBtn.textContent = readyCount > 0 ? ('確認匯入 ' + readyCount + ' 筆') : '無可匯入資料';

    var wrap = $('json-preview-wrap');
    if (!all.length) {
      wrap.innerHTML = '<div style="padding:14px;text-align:center;color:var(--text-muted);font-size:0.82rem">沒有剩餘的預覽資料，請返回上一步重新貼上</div>';
      return;
    }

    var sym = getCurrencySymbol();
    if (jsonImportState.importType === 'fuel') {
      wrap.innerHTML =
        '<table class="preview-table">' +
        '<thead><tr><th>狀態</th><th>日期</th><th>里程</th><th>單價</th><th>公升</th><th>總金額</th><th>加滿</th><th>移除</th></tr></thead>' +
        '<tbody>' +
        all.map(function (rec, idx) {
          var d = rec.data;
          var badge = rec.isInvalid
            ? '<span class="dup-tag invalid">' + escapeHtml(rec.reason || '無效') + '</span>'
            : rec.isDuplicate
              ? '<span class="dup-tag dup">重複</span>'
              : '<span class="dup-tag new">新增</span>';
          return (
            '<tr class="' + (rec.isDuplicate && jsonImportState.skipDuplicates ? 'is-dup' : '') + '">' +
            '<td>' + badge + '</td>' +
            '<td>' + escapeHtml(d.date || '--') + '</td>' +
            '<td>' + (d.odometer !== '' ? formatNumber(d.odometer, 0) : '<span class="odo-missing">未填里程</span>') + '</td>' +
            '<td>' + (d.unitPrice !== '' ? sym + formatNumber(d.unitPrice, 2) : '--') + '</td>' +
            '<td>' + (d.liters !== '' ? formatNumber(d.liters, 2) : '--') + '</td>' +
            '<td>' + (d.totalCost !== '' ? sym + formatNumber(d.totalCost, 0) : '--') + '</td>' +
            '<td>' + escapeHtml(d.isFullTank) + '</td>' +
            '<td><button type="button" class="btn-row-del" data-json-remove-idx="' + idx + '" aria-label="刪除此列" title="刪除此列">✕</button></td>' +
            '</tr>'
          );
        }).join('') +
        '</tbody></table>';
    } else {
      wrap.innerHTML =
        '<table class="preview-table">' +
        '<thead><tr><th>狀態</th><th>日期</th><th>里程</th><th>類別</th><th>項目</th><th>金額</th><th>移除</th></tr></thead>' +
        '<tbody>' +
        all.map(function (rec, idx) {
          var d = rec.data;
          var badge = rec.isInvalid
            ? '<span class="dup-tag invalid">' + escapeHtml(rec.reason || '無效') + '</span>'
            : rec.isDuplicate
              ? '<span class="dup-tag dup">重複</span>'
              : '<span class="dup-tag new">新增</span>';
          return (
            '<tr class="' + (rec.isDuplicate && jsonImportState.skipDuplicates ? 'is-dup' : '') + '">' +
            '<td>' + badge + '</td>' +
            '<td>' + escapeHtml(d.date || '--') + '</td>' +
            '<td>' + (d.odometer !== '' ? formatNumber(d.odometer, 0) : '<span class="odo-missing">未填里程</span>') + '</td>' +
            '<td>' + escapeHtml(d.category) + '</td>' +
            '<td>' + escapeHtml(d.item || '--') + '</td>' +
            '<td>' + sym + formatNumber(d.cost, 0) + '</td>' +
            '<td><button type="button" class="btn-row-del" data-json-remove-idx="' + idx + '" aria-label="刪除此列" title="刪除此列">✕</button></td>' +
            '</tr>'
          );
        }).join('') +
        '</tbody></table>';
    }
  }

  function updateJsonProgress(done, total, labelText) {
    var pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    $('json-progress-box').classList.remove('hidden');
    $('json-progress-text').textContent = labelText || ('正在匯入 ' + done + ' / ' + total + ' 筆...');
    $('json-progress-pct').textContent = pct + '%';
    $('json-progress-fill').style.width = pct + '%';
  }

  function executeJsonImport() {
    if (jsonImportState.isImporting) return;
    var targets = getJsonImportTargets().map(function (r) { return r.data; });
    if (!targets.length) {
      showToast('目前沒有需要匯入的新資料', 'warn');
      return;
    }

    var total = targets.length;
    var skippedDupCount = jsonImportState.skipDuplicates
      ? jsonImportState.parsedRecords.filter(function (r) { return !r.isInvalid && r.isDuplicate; }).length
      : 0;

    jsonImportState.isImporting = true;
    $('btn-json-confirm').disabled = true;
    $('btn-json-prev-3').disabled = true;
    $('btn-json-close').disabled = true;
    $('json-skip-duplicates').disabled = true;
    updateJsonProgress(0, total, '正在匯入 0 / ' + total + ' 筆...');

    runBatchedImportToBackend({
      targets: targets,
      vehicleId: jsonImportState.vehicleId,
      importType: jsonImportState.importType,
      onProgress: updateJsonProgress
    })
      .then(function (res) {
        jsonImportState.isImporting = false;
        $('json-skip-duplicates').disabled = false;
        closeModals();
        if (res.isDemo) renderAll();
        showToast(
          '匯入完成！成功新增 ' + res.importedCount + ' 筆' +
          (skippedDupCount ? '（略過重複 ' + skippedDupCount + ' 筆）' : '') +
          (res.usedFallback || res.isDemo ? '' : '，已重算歷史油耗'),
          'ok'
        );
      })
      .catch(function (err) {
        var soFar = err.importedSoFar || 0;
        jsonImportState.isImporting = false;
        $('btn-json-confirm').disabled = false;
        $('btn-json-prev-3').disabled = false;
        $('btn-json-close').disabled = false;
        $('json-skip-duplicates').disabled = false;
        updateJsonProgress(soFar, total, '匯入中斷：已寫入 ' + soFar + ' 筆（' + err.message + '）');
        showToast('匯入失敗：' + err.message, 'err');
        if (soFar > 0) syncFromServer(false);
      });
  }

  function bindJsonImportEvents() {
    $('json-import-vehicle-id').addEventListener('change', function () {
      jsonImportState.vehicleId = this.value;
    });

    document.querySelectorAll('.import-type-card[data-json-import-type]').forEach(function (card) {
      card.addEventListener('click', function () {
        jsonImportState.importType = card.dataset.jsonImportType;
        document.querySelectorAll('.import-type-card[data-json-import-type]').forEach(function (c) {
          c.classList.toggle('active', c === card);
        });
      });
    });

    $('btn-json-next-1').addEventListener('click', function () {
      jsonImportState.vehicleId = $('json-import-vehicle-id').value;
      if (!jsonImportState.vehicleId) {
        showToast('請先選擇目標車輛', 'warn');
        return;
      }
      setJsonImportStep(2);
    });

    $('btn-copy-gemini-prompt').addEventListener('click', function () {
      var prompt = getGeminiPrompt(jsonImportState.importType);
      copyText(prompt, '已複製指令！請連同 Drivvo 截圖一起貼給 Gemini');
    });

    $('btn-json-clear').addEventListener('click', function () {
      $('json-import-textarea').value = '';
      $('json-parse-error').classList.add('hidden');
    });

    $('btn-json-prev-2').addEventListener('click', function () { setJsonImportStep(1); });

    $('btn-json-next-2').addEventListener('click', function () {
      var errEl = $('json-parse-error');
      errEl.classList.add('hidden');
      var rawText = $('json-import-textarea').value;
      try {
        var rawItems = extractJsonArrayFromText(rawText);
        if (!rawItems.length) {
          throw new Error('解析結果為空陣列，請確認貼上的 JSON 內容');
        }
        jsonImportState.parsedRecords = normalizeJsonImportRecords(rawItems);
        setJsonImportStep(3);
      } catch (err) {
        errEl.textContent = '解析失敗：' + err.message;
        errEl.classList.remove('hidden');
      }
    });

    $('json-skip-duplicates').addEventListener('change', function () {
      jsonImportState.skipDuplicates = this.checked;
      renderJsonPreview();
    });

    $('json-preview-wrap').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-json-remove-idx]');
      if (!btn || jsonImportState.isImporting) return;
      var idx = Number(btn.dataset.jsonRemoveIdx);
      if (idx >= 0 && idx < jsonImportState.parsedRecords.length) {
        jsonImportState.parsedRecords.splice(idx, 1);
        renderJsonPreview();
      }
    });

    $('btn-json-prev-3').addEventListener('click', function () { setJsonImportStep(2); });
    $('btn-json-confirm').addEventListener('click', executeJsonImport);
  }

  function enterDemoMode() {
    state.isDemo = true;
    storageSet(STORAGE_KEYS.DEMO_MODE, '1');
    var savedDemo = storageGet(STORAGE_KEYS.DEMO_DATA);
    if (savedDemo) {
      try {
        state.data = JSON.parse(savedDemo);
      } catch (e) {
        state.data = buildDemoData();
      }
    } else {
      state.data = buildDemoData();
      saveDemoData();
    }
    ensureSelectedVehicle();
    renderAll();
    showToast('已進入展示體驗模式，所有操作僅存於本機', 'info');
  }

  // ==================== 啟動流程與 ?gas= 自動綁定 ====================
  function registerServiceWorker() {
    if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(function () {});
    }
  }

  function handleRecalculateAllClick() {
    var btn = $('btn-recalculate-all');
    if (btn.disabled) return;

    if (state.isDemo) {
      recalcAllLocalVehicles(state.data);
      saveDemoData();
      renderAll();
      showToast('已重新計算全部車輛油耗（展示模式）', 'ok');
      return;
    }

    if (!state.gasUrl) {
      showToast('請先綁定 GAS 網址', 'warn');
      return;
    }

    btn.disabled = true;
    btn.textContent = '🔄 計算中...';
    gasPost('recalculateAll', {})
      .then(function (res) {
        var count = res && res.vehicleCount ? res.vehicleCount : 0;
        return syncFromServer(false).then(function () {
          showToast('已完成 ' + count + ' 台車輛的油耗重算', 'ok');
        });
      })
      .catch(function (err) {
        showToast('重算失敗：' + err.message, 'err');
      })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = '🔄 重新計算全部油耗';
      });
  }

  function init() {
    var savedRange = storageGet(STORAGE_KEYS.AVG_KPL_RANGE);
    if (['all', '3y', '1y', '6m', 'ytd'].indexOf(savedRange) !== -1) {
      state.avgKplRange = savedRange;
    }
    applyTheme(storageGet(STORAGE_KEYS.THEME) || 'dark');
    bindEvents();
    registerServiceWorker();

    // 1. 自動檢查網址列 ?gas= 參數
    var params = new URLSearchParams(window.location.search);
    var urlGas = params.get('gas');
    if (urlGas && isValidGasUrl(urlGas)) {
      var trimmedGas = urlGas.trim();
      var prevGas = storageGet(STORAGE_KEYS.GAS_URL);
      if (prevGas && prevGas !== trimmedGas) {
        storageRemove(STORAGE_KEYS.CACHE);
        storageRemove(STORAGE_KEYS.SELECTED_VEHICLE);
      }
      storageSet(STORAGE_KEYS.GAS_URL, trimmedGas);
      storageRemove(STORAGE_KEYS.DEMO_MODE);
      state.gasUrl = trimmedGas;
      state.isDemo = false;

      // 清除網址列 ?gas= 參數，保持網址乾淨
      params.delete('gas');
      var remaining = params.toString();
      var cleanUrl = window.location.pathname + (remaining ? '?' + remaining : '') + window.location.hash;
      window.history.replaceState({}, '', cleanUrl);

      showAppShell();
      showToast('已自動綁定共用車庫，正在載入資料...', 'ok');
      syncFromServer(false);
      return;
    }

    // 2. 檢查本機是否已綁定 GAS 網址
    var savedGas = storageGet(STORAGE_KEYS.GAS_URL);
    if (savedGas && isValidGasUrl(savedGas)) {
      state.gasUrl = savedGas;
      state.isDemo = false;
      loadCacheAndRevalidate();
      return;
    }

    // 3. 檢查是否上次停留在展示體驗模式
    if (storageGet(STORAGE_KEYS.DEMO_MODE) === '1') {
      enterDemoMode();
      return;
    }

    // 4. 首次使用 → 顯示綁定引導畫面
    showOnboarding();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
