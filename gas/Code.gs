/**
 * 多車輛管理 / 加油油耗分析 / 雙重保養提醒 PWA — Google Apps Script 後端 API
 *
 * 特色：
 * 1. 支援公開分享（每人獨立綁定自己的 Google 試算表）與多人共用同一車庫（透過 ?gas= 參數共用同份試算表）。
 * 2. 一鍵初始化 5 個分頁（setupSheets），冪等安全、不覆蓋既有資料。
 * 3. Drivvo / 機車小幫手標準油耗演算法（正確處理未加滿、漏記、批次 setValues() 回寫、雙表最大里程同步）。
 * 4. 所有寫入操作皆使用 LockService.getScriptLock() 防止多人併發覆蓋。
 * 5. doPost 支援 Content-Type: text/plain;charset=utf-8，避開前端 CORS OPTIONS 預檢。
 *
 * 注意：本檔案嚴禁寫死任何個人資料、真實車牌、預設網址或試算表 ID。
 */

// ==================== 常數與資料表結構定義 ====================

var SHEETS = {
  SETTINGS: '00_車庫設定',
  VEHICLES: '01_車輛清單',
  FUEL: '02_加油紀錄',
  EXPENSES: '03_保養與支出',
  REMINDERS: '04_保養提醒規則'
};

var HEADERS = {
  SETTINGS: ['settingKey', 'value', 'description'],
  VEHICLES: [
    'vehicleId',
    'name',
    'type',
    'brand',
    'plateNo',
    'fuelType',
    'tankCapacity',
    'currentOdometer',
    'isActive',
    'note',
    'updatedAt'
  ],
  FUEL: [
    'logId',
    'vehicleId',
    'date',
    'odometer',
    'fuelType',
    'unitPrice',
    'liters',
    'totalCost',
    'isFullTank',
    'isMissedPrev',
    'tripDistance',
    'kmPerLiter',
    'costPerKm',
    'recordedBy',
    'note',
    'createdAt'
  ],
  EXPENSES: [
    'expId',
    'vehicleId',
    'date',
    'odometer',
    'category',
    'item',
    'cost',
    'shop',
    'recordedBy',
    'note',
    'createdAt'
  ],
  REMINDERS: [
    'ruleId',
    'vehicleId',
    'item',
    'intervalKm',
    'intervalDays',
    'lastOdometer',
    'lastDate',
    'isActive',
    'note'
  ]
};

// 需要強制設為純文字格式（'@'）的欄位（避免日期被自動轉成 Date 物件或吃掉前導零）
var TEXT_COLUMNS = {
  SETTINGS: ['settingKey', 'description'],
  VEHICLES: ['vehicleId', 'name', 'type', 'brand', 'plateNo', 'fuelType', 'isActive', 'note', 'updatedAt'],
  FUEL: ['logId', 'vehicleId', 'date', 'fuelType', 'isFullTank', 'isMissedPrev', 'recordedBy', 'note', 'createdAt'],
  EXPENSES: ['expId', 'vehicleId', 'date', 'category', 'item', 'shop', 'recordedBy', 'note', 'createdAt'],
  REMINDERS: ['ruleId', 'vehicleId', 'item', 'lastDate', 'isActive', 'note']
};

var VALID_VEHICLE_TYPES = ['機車', '汽車'];
var VALID_FUEL_TYPES = ['92', '95', '98', '柴油', '電車'];
var VALID_EXPENSE_CATEGORIES = ['保養', '維修', '稅金', '保險', '停車/過路', '改裝/美容', '其他'];

var DEFAULT_SETTINGS = [
  ['garageName', '我的車庫', '車庫名稱（顯示於網頁標題與分享畫面）'],
  ['defaultCurrency', 'TWD', '預設幣別（例如 TWD、USD、JPY）'],
  ['reminderWarnKm', 100, '保養里程提前提醒門檻（公里）'],
  ['reminderWarnDays', 7, '保養天數提前提醒門檻（天）']
];

var HEADER_BG_COLOR = '#f3f4f6';
var LOCK_TIMEOUT_MS = 15000;

// ==================== 一鍵初始化試算表 ====================

/**
 * 一鍵初始化試算表（可直接在 Apps Script 編輯器執行）。
 * - 若分頁不存在：自動建立、寫入表頭、套用樣式與凍結第 1 列。
 * - 若分頁已存在：檢查並補齊缺少的表頭欄位，絕不覆蓋既有資料。
 * - 00_車庫設定：僅補寫尚未存在的預設設定鍵。
 * - 01_車輛清單：若表內無任何資料列，建立 2 筆通用範例車。
 */
function setupSheets() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('找不到綁定的 Google 試算表，請從試算表的「擴充功能 → Apps Script」開啟本專案。');
  }

  var settingsSheet = ensureSheetWithHeaders_(ss, SHEETS.SETTINGS, HEADERS.SETTINGS, TEXT_COLUMNS.SETTINGS);
  var vehiclesSheet = ensureSheetWithHeaders_(ss, SHEETS.VEHICLES, HEADERS.VEHICLES, TEXT_COLUMNS.VEHICLES);
  ensureSheetWithHeaders_(ss, SHEETS.FUEL, HEADERS.FUEL, TEXT_COLUMNS.FUEL);
  ensureSheetWithHeaders_(ss, SHEETS.EXPENSES, HEADERS.EXPENSES, TEXT_COLUMNS.EXPENSES);
  ensureSheetWithHeaders_(ss, SHEETS.REMINDERS, HEADERS.REMINDERS, TEXT_COLUMNS.REMINDERS);

  seedDefaultSettings_(settingsSheet);
  seedSampleVehicles_(vehiclesSheet);

  SpreadsheetApp.flush();
  return { ok: true, message: '試算表初始化完成' };
}

/**
 * 確保所有核心分頁存在（供 API 執行時防呆呼叫，不寫入範例車輛）。
 */
function ensureAllSheets_(ss) {
  ensureSheetWithHeaders_(ss, SHEETS.SETTINGS, HEADERS.SETTINGS, TEXT_COLUMNS.SETTINGS);
  ensureSheetWithHeaders_(ss, SHEETS.VEHICLES, HEADERS.VEHICLES, TEXT_COLUMNS.VEHICLES);
  ensureSheetWithHeaders_(ss, SHEETS.FUEL, HEADERS.FUEL, TEXT_COLUMNS.FUEL);
  ensureSheetWithHeaders_(ss, SHEETS.EXPENSES, HEADERS.EXPENSES, TEXT_COLUMNS.EXPENSES);
  ensureSheetWithHeaders_(ss, SHEETS.REMINDERS, HEADERS.REMINDERS, TEXT_COLUMNS.REMINDERS);
}

/**
 * 確保指定分頁存在、表頭齊全、樣式一致並凍結首列（不覆蓋既有資料）。
 */
function ensureSheetWithHeaders_(ss, sheetName, expectedHeaders, textColNames) {
  var sheet = ss.getSheetByName(sheetName);
  var isNew = false;

  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    isNew = true;
  }

  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();

  if (isNew || lastRow === 0) {
    sheet.getRange(1, 1, 1, expectedHeaders.length).setValues([expectedHeaders]);
    styleHeaderRange_(sheet.getRange(1, 1, 1, expectedHeaders.length));
  } else {
    var existingWidth = Math.max(lastCol, expectedHeaders.length);
    var existingHeaders = sheet.getRange(1, 1, 1, existingWidth).getValues()[0];
    var normalizedExisting = [];
    var hasAnyHeader = false;

    for (var i = 0; i < existingHeaders.length; i++) {
      var h = String(existingHeaders[i] || '').trim();
      normalizedExisting.push(h);
      if (h !== '') {
        hasAnyHeader = true;
      }
    }

    if (!hasAnyHeader) {
      sheet.getRange(1, 1, 1, expectedHeaders.length).setValues([expectedHeaders]);
      styleHeaderRange_(sheet.getRange(1, 1, 1, expectedHeaders.length));
    } else {
      // 僅將缺少的表頭欄位補寫到第 1 列右側，不動既有欄位順序與資料
      var missingHeaders = [];
      for (var j = 0; j < expectedHeaders.length; j++) {
        if (normalizedExisting.indexOf(expectedHeaders[j]) === -1) {
          missingHeaders.push(expectedHeaders[j]);
        }
      }
      if (missingHeaders.length > 0) {
        var appendStartCol = lastCol + 1;
        sheet.getRange(1, appendStartCol, 1, missingHeaders.length).setValues([missingHeaders]);
        styleHeaderRange_(sheet.getRange(1, appendStartCol, 1, missingHeaders.length));
      }
    }
  }

  sheet.setFrozenRows(1);

  // 套用純文字格式至文字欄位（第 2 列起）
  var activeHeaders = getSheetHeaders_(sheet);
  var maxDataRows = Math.max(sheet.getMaxRows() - 1, 1);
  if (Array.isArray(textColNames) && textColNames.length > 0) {
    for (var t = 0; t < textColNames.length; t++) {
      var colIdx = activeHeaders.indexOf(textColNames[t]);
      if (colIdx !== -1) {
        sheet.getRange(2, colIdx + 1, maxDataRows, 1).setNumberFormat('@');
      }
    }
  }

  return sheet;
}

/**
 * 設定表頭粗體與淡灰底色。
 */
function styleHeaderRange_(range) {
  range.setFontWeight('bold').setBackground(HEADER_BG_COLOR);
}

/**
 * 補寫尚未存在的預設車庫設定（不覆蓋既有值）。
 */
function seedDefaultSettings_(settingsSheet) {
  var existingKeys = {};
  var lastRow = settingsSheet.getLastRow();
  var headers = getSheetHeaders_(settingsSheet);
  var keyIdx = headers.indexOf('settingKey');

  if (lastRow > 1 && keyIdx !== -1) {
    var existingRows = settingsSheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
    for (var i = 0; i < existingRows.length; i++) {
      var k = String(existingRows[i][keyIdx] || '').trim();
      if (k !== '') {
        existingKeys[k] = true;
      }
    }
  }

  var toAppend = [];
  for (var j = 0; j < DEFAULT_SETTINGS.length; j++) {
    var def = DEFAULT_SETTINGS[j];
    if (!existingKeys[def[0]]) {
      var row = new Array(headers.length);
      for (var c = 0; c < headers.length; c++) {
        row[c] = '';
      }
      setRowValue_(row, headers, 'settingKey', def[0]);
      setRowValue_(row, headers, 'value', def[1]);
      setRowValue_(row, headers, 'description', def[2]);
      toAppend.push(row);
    }
  }

  if (toAppend.length > 0) {
    settingsSheet.getRange(settingsSheet.getLastRow() + 1, 1, toAppend.length, headers.length).setValues(toAppend);
  }
}

/**
 * 若車輛清單完全無資料，建立 2 筆通用範例車。
 */
function seedSampleVehicles_(vehiclesSheet) {
  if (vehiclesSheet.getLastRow() > 1) {
    return;
  }

  var headers = getSheetHeaders_(vehiclesSheet);
  var now = nowIso_();
  var samples = [
    {
      vehicleId: 'VEH-SAMPLE-1',
      name: '範例機車 - 125cc',
      type: '機車',
      brand: '',
      plateNo: '',
      fuelType: '92',
      tankCapacity: 6,
      currentOdometer: 0,
      isActive: 'Y',
      note: '初始化範例車輛，可直接編輯或刪除',
      updatedAt: now
    },
    {
      vehicleId: 'VEH-SAMPLE-2',
      name: '範例汽車 - 休旅車',
      type: '汽車',
      brand: '',
      plateNo: '',
      fuelType: '95',
      tankCapacity: 55,
      currentOdometer: 0,
      isActive: 'Y',
      note: '初始化範例車輛，可直接編輯或刪除',
      updatedAt: now
    }
  ];

  var rows = samples.map(function (obj) {
    return objectToRow_(obj, headers);
  });

  vehiclesSheet.getRange(2, 1, rows.length, headers.length).setValues(rows);
}

// ==================== 核心計算邏輯（油耗防呆＋里程同步） ====================

/**
 * 重新計算指定車輛的所有加油油耗指標，並同步最大里程至 01_車輛清單。
 * 演算法遵循 Drivvo / 機車小幫手標準邏輯：
 * - 依 odometer 由小到大排序（同里程依 date、createdAt、原列號排序）。
 * - isMissedPrev == 'Y'：中斷累積，kmPerLiter 等留空；若同時加滿則作為新基準起點。
 * - isFullTank == 'N'：將本次公升數與油錢暫存累積，本次不計算油耗。
 * - isFullTank == 'Y' 且前方有有效基準點：計算區間里程、kmPerLiter、costPerKm，並清空暫存。
 * - 全部計算在記憶體完成，使用 setValues() 一次批次寫回。
 */
function recalculateVehicleFuelStats(vehicleId) {
  var targetVehicleId = String(vehicleId || '').trim();
  if (!targetVehicleId) {
    return { vehicleId: '', updatedCount: 0, currentOdometer: null };
  }

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var tz = ss.getSpreadsheetTimeZone() || 'Asia/Taipei';
  var fuelSheet = ss.getSheetByName(SHEETS.FUEL);
  var updatedCount = 0;

  if (fuelSheet && fuelSheet.getLastRow() > 1) {
    var headers = getSheetHeaders_(fuelSheet);
    var numRows = fuelSheet.getLastRow() - 1;
    var values = fuelSheet.getRange(2, 1, numRows, headers.length).getValues();

    var idxVehicleId = headers.indexOf('vehicleId');
    var idxDate = headers.indexOf('date');
    var idxCreatedAt = headers.indexOf('createdAt');
    var idxOdometer = headers.indexOf('odometer');
    var idxLiters = headers.indexOf('liters');
    var idxTotalCost = headers.indexOf('totalCost');
    var idxIsFullTank = headers.indexOf('isFullTank');
    var idxIsMissedPrev = headers.indexOf('isMissedPrev');
    var idxTripDist = headers.indexOf('tripDistance');
    var idxKmPerLiter = headers.indexOf('kmPerLiter');
    var idxCostPerKm = headers.indexOf('costPerKm');

    // 在記憶體保留所有列的 [tripDistance, kmPerLiter, costPerKm]
    var statsMatrix = new Array(numRows);
    var targetItems = [];

    for (var i = 0; i < numRows; i++) {
      var row = values[i];
      statsMatrix[i] = [
        idxTripDist !== -1 ? row[idxTripDist] : '',
        idxKmPerLiter !== -1 ? row[idxKmPerLiter] : '',
        idxCostPerKm !== -1 ? row[idxCostPerKm] : ''
      ];

      var rowVid = idxVehicleId !== -1 ? String(row[idxVehicleId] || '').trim() : '';
      if (rowVid === targetVehicleId) {
        targetItems.push({
          rowIndex: i,
          odometer: idxOdometer !== -1 ? toNumberOrNull_(row[idxOdometer]) : null,
          date: idxDate !== -1 ? formatDateYmd_(row[idxDate], tz) : '',
          createdAt: idxCreatedAt !== -1 ? String(row[idxCreatedAt] || '') : '',
          liters: idxLiters !== -1 ? toNumberOrNull_(row[idxLiters]) : null,
          totalCost: idxTotalCost !== -1 ? toNumberOrNull_(row[idxTotalCost]) : null,
          isFullTank: normalizeYN_(idxIsFullTank !== -1 ? row[idxIsFullTank] : '', 'Y'),
          isMissedPrev: normalizeYN_(idxIsMissedPrev !== -1 ? row[idxIsMissedPrev] : '', 'N')
        });
      }
    }

    // 排序規則改為「日期為主」：
    // 1. 先依 date（YYYY-MM-DD）由舊到新（空日期排最後）
    // 2. 同一天有多筆時，有效里程（> 0）排在前面並由小到大排序；空白/<=0 里程排在同日最後
    // 3. 再依 createdAt -> rowIndex 穩定排序
    targetItems.sort(function (a, b) {
      var aHasDate = Boolean(a.date);
      var bHasDate = Boolean(b.date);
      if (aHasDate && !bHasDate) return -1;
      if (!aHasDate && bHasDate) return 1;
      if (aHasDate && bHasDate && a.date !== b.date) {
        return a.date < b.date ? -1 : 1;
      }
      var aValidOdo = a.odometer !== null && a.odometer > 0;
      var bValidOdo = b.odometer !== null && b.odometer > 0;
      if (aValidOdo && !bValidOdo) return -1;
      if (!aValidOdo && bValidOdo) return 1;
      if (aValidOdo && bValidOdo && a.odometer !== b.odometer) {
        return a.odometer - b.odometer;
      }
      if (a.createdAt !== b.createdAt) {
        return a.createdAt < b.createdAt ? -1 : 1;
      }
      return a.rowIndex - b.rowIndex;
    });

    var lastFullOdometer = null;
    var pendingLiters = 0;
    var pendingCost = 0;

    for (var j = 0; j < targetItems.length; j++) {
      var item = targetItems[j];
      var litersVal = item.liters !== null ? item.liters : 0;
      var costVal = item.totalCost !== null ? item.totalCost : 0;

      var outTrip = '';
      var outKmPerL = '';
      var outCostPerKm = '';

      if (item.odometer === null || item.odometer <= 0) {
        // 空白或無效里程（<= 0）：不計算油耗並自動重置基準，避免跨區間算出異常超高油耗
        lastFullOdometer = null;
        pendingLiters = 0;
        pendingCost = 0;
      } else if (item.isMissedPrev === 'Y') {
        // 中間有漏記：中斷累積，重新建立基準（只有當次加滿才可作為有效起點）
        pendingLiters = 0;
        pendingCost = 0;
        lastFullOdometer = item.isFullTank === 'Y' ? item.odometer : null;
      } else if (item.isFullTank === 'N') {
        // 沒加滿：若前方有基準點，暫存累積本次公升數與油錢
        if (lastFullOdometer !== null) {
          pendingLiters += litersVal;
          pendingCost += costVal;
        }
      } else {
        // 有加滿（且無漏記）
        if (lastFullOdometer !== null) {
          var dist = round2_(item.odometer - lastFullOdometer);
          var totalLiters = pendingLiters + litersVal;
          var totalCostSum = pendingCost + costVal;

          if (dist > 0) {
            outTrip = dist;
            outKmPerL = totalLiters > 0 ? round2_(dist / totalLiters) : '';
            outCostPerKm = round2_(totalCostSum / dist);
          }
        }
        // 無論是否為首筆基準，皆更新為本次加滿里程並清空暫存
        lastFullOdometer = item.odometer;
        pendingLiters = 0;
        pendingCost = 0;
      }

      statsMatrix[item.rowIndex] = [outTrip, outKmPerL, outCostPerKm];
      updatedCount++;
    }

    // 批次寫回三欄（若表頭維持預設相鄰順序則一次呼叫 setValues）
    if (idxTripDist !== -1 && idxKmPerLiter !== -1 && idxCostPerKm !== -1 && updatedCount > 0) {
      if (idxKmPerLiter === idxTripDist + 1 && idxCostPerKm === idxTripDist + 2) {
        fuelSheet.getRange(2, idxTripDist + 1, numRows, 3).setValues(statsMatrix);
      } else {
        var colTrip = statsMatrix.map(function (r) { return [r[0]]; });
        var colKpl = statsMatrix.map(function (r) { return [r[1]]; });
        var colCpk = statsMatrix.map(function (r) { return [r[2]]; });
        fuelSheet.getRange(2, idxTripDist + 1, numRows, 1).setValues(colTrip);
        fuelSheet.getRange(2, idxKmPerLiter + 1, numRows, 1).setValues(colKpl);
        fuelSheet.getRange(2, idxCostPerKm + 1, numRows, 1).setValues(colCpk);
      }
    }
  }

  var currentOdo = syncVehicleCurrentOdometer_(ss, targetVehicleId);
  return {
    vehicleId: targetVehicleId,
    updatedCount: updatedCount,
    currentOdometer: currentOdo
  };
}

/**
 * 掃描 02_加油紀錄 與 03_保養與支出 中指定車輛的最大里程，並同步回 01_車輛清單。
 * 若無任何有效里程紀錄，則維持車輛原有的 currentOdometer 不覆寫。
 */
function syncVehicleCurrentOdometer_(ss, vehicleId) {
  var targetVehicleId = String(vehicleId || '').trim();
  if (!targetVehicleId) {
    return null;
  }

  var maxOdo = null;

  var fuelSheet = ss.getSheetByName(SHEETS.FUEL);
  maxOdo = findMaxOdometerInSheet_(fuelSheet, targetVehicleId, maxOdo);

  var expSheet = ss.getSheetByName(SHEETS.EXPENSES);
  maxOdo = findMaxOdometerInSheet_(expSheet, targetVehicleId, maxOdo);

  if (maxOdo === null) {
    return null;
  }

  var roundedMax = round2_(maxOdo);
  var vehiclesSheet = ss.getSheetByName(SHEETS.VEHICLES);
  if (!vehiclesSheet || vehiclesSheet.getLastRow() <= 1) {
    return roundedMax;
  }

  var headers = getSheetHeaders_(vehiclesSheet);
  var numRows = vehiclesSheet.getLastRow() - 1;
  var rows = vehiclesSheet.getRange(2, 1, numRows, headers.length).getValues();
  var idxVid = headers.indexOf('vehicleId');
  var idxOdo = headers.indexOf('currentOdometer');
  var idxUpdated = headers.indexOf('updatedAt');

  if (idxVid === -1 || idxOdo === -1) {
    return roundedMax;
  }

  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][idxVid] || '').trim() === targetVehicleId) {
      rows[i][idxOdo] = roundedMax;
      if (idxUpdated !== -1) {
        rows[i][idxUpdated] = nowIso_();
      }
      vehiclesSheet.getRange(2 + i, 1, 1, headers.length).setValues([rows[i]]);
      break;
    }
  }

  return roundedMax;
}

/**
 * 協助掃描單一分頁中某輛車出現的最大有效里程。
 */
function findMaxOdometerInSheet_(sheet, vehicleId, currentMax) {
  if (!sheet || sheet.getLastRow() <= 1) {
    return currentMax;
  }

  var headers = getSheetHeaders_(sheet);
  var idxVid = headers.indexOf('vehicleId');
  var idxOdo = headers.indexOf('odometer');
  if (idxVid === -1 || idxOdo === -1) {
    return currentMax;
  }

  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getValues();
  var maxVal = currentMax;

  for (var i = 0; i < values.length; i++) {
    if (String(values[i][idxVid] || '').trim() !== vehicleId) {
      continue;
    }
    var odo = toNumberOrNull_(values[i][idxOdo]);
    if (odo !== null && odo > 0 && (maxVal === null || odo > maxVal)) {
      maxVal = odo;
    }
  }

  return maxVal;
}

// ==================== Web App API 路由 ====================

/**
 * HTTP GET 入口。
 * 支援：
 * - ?action=getAllData：一次回傳全部 5 個分頁資料供前端快取秒開。
 * - ?action=ping（或未帶 action）：回傳 API 健康狀態。
 */
function doGet(e) {
  try {
    var action = e && e.parameter && e.parameter.action ? String(e.parameter.action).trim() : '';

    if (action === '' || action === 'ping') {
      return jsonResponse_({
        ok: true,
        status: 'ok',
        message: 'Garage GAS API ready. Use ?action=getAllData',
        syncedAt: nowIso_()
      });
    }

    if (action === 'getAllData') {
      var ss = SpreadsheetApp.getActiveSpreadsheet();
      ensureAllSheets_(ss);
      var tz = ss.getSpreadsheetTimeZone() || 'Asia/Taipei';

      var settingsList = readSheetObjects_(ss.getSheetByName(SHEETS.SETTINGS), tz, []);
      var settingsMap = {};
      for (var i = 0; i < settingsList.length; i++) {
        var key = String(settingsList[i].settingKey || '').trim();
        if (key !== '') {
          settingsMap[key] = parseSettingValue_(settingsList[i].value);
        }
      }

      var vehicles = readSheetObjects_(ss.getSheetByName(SHEETS.VEHICLES), tz, [], ['tankCapacity', 'currentOdometer']);
      var fuelLogs = readSheetObjects_(
        ss.getSheetByName(SHEETS.FUEL),
        tz,
        ['date'],
        ['odometer', 'unitPrice', 'liters', 'totalCost', 'tripDistance', 'kmPerLiter', 'costPerKm']
      );
      var expenses = readSheetObjects_(
        ss.getSheetByName(SHEETS.EXPENSES),
        tz,
        ['date'],
        ['odometer', 'cost']
      );
      var reminders = readSheetObjects_(
        ss.getSheetByName(SHEETS.REMINDERS),
        tz,
        ['lastDate'],
        ['intervalKm', 'intervalDays', 'lastOdometer']
      );

      return jsonResponse_({
        ok: true,
        settings: settingsMap,
        settingsList: settingsList,
        vehicles: vehicles,
        fuelLogs: fuelLogs,
        expenses: expenses,
        reminders: reminders,
        syncedAt: nowIso_()
      });
    }

    return jsonResponse_({ ok: false, error: '不支援的 GET action: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: errorMessage_(err) });
  }
}

/**
 * HTTP POST 入口。
 * 前端請使用 Content-Type: text/plain;charset=utf-8 傳送 JSON 字串以避開 CORS OPTIONS 預檢。
 * 請求格式支援 { action, data: {...} } 或扁平欄位 { action, ...fields }。
 */
function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;

  try {
    var payload = parseRequestBody_(e);
    var action = String(payload.action || '').trim();
    if (!action) {
      return jsonResponse_({ ok: false, error: '缺少 action 參數' });
    }

    // 所有寫入／修改／刪除操作皆上鎖，防止多人共用時同時寫入造成覆蓋
    locked = lock.tryLock(LOCK_TIMEOUT_MS);
    if (!locked) {
      return jsonResponse_({ ok: false, error: '目前有多人同時寫入，請稍後再試' });
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    ensureAllSheets_(ss);
    var tz = ss.getSpreadsheetTimeZone() || 'Asia/Taipei';
    var data = extractPayloadData_(payload);

    var result;
    switch (action) {
      case 'saveVehicle':
        result = handleSaveVehicle_(ss, data);
        break;
      case 'deleteVehicle':
        result = handleDeleteVehicle_(ss, data, payload);
        break;
      case 'saveFuelLog':
        result = handleSaveFuelLog_(ss, tz, data);
        break;
      case 'deleteFuelLog':
        result = handleDeleteFuelLog_(ss, data);
        break;
      case 'saveExpense':
        result = handleSaveExpense_(ss, tz, data, payload);
        break;
      case 'deleteExpense':
        result = handleDeleteExpense_(ss, data);
        break;
      case 'saveReminder':
        result = handleSaveReminder_(ss, tz, data);
        break;
      case 'deleteReminder':
        result = handleDeleteReminder_(ss, data);
        break;
      case 'saveSettings':
        result = handleSaveSettings_(ss, data, payload);
        break;
      case 'batchImport':
        result = handleBatchImport_(ss, tz, data);
        break;
      case 'batchImportFuelLogs':
        result = handleBatchImportFuelLogs_(ss, tz, data);
        break;
      case 'batchImportExpenses':
        result = handleBatchImportExpenses_(ss, tz, data);
        break;
      case 'recalculateAll':
        result = handleRecalculateAll_(ss, data);
        break;
      default:
        return jsonResponse_({ ok: false, error: '不支援的 POST action: ' + action });
    }

    SpreadsheetApp.flush();
    result.ok = true;
    result.syncedAt = nowIso_();
    return jsonResponse_(result);
  } catch (err) {
    return jsonResponse_({ ok: false, error: errorMessage_(err) });
  } finally {
    if (locked) {
      lock.releaseLock();
    }
  }
}

// ==================== 各項業務 Action 處理函式 ====================

/**
 * 新增或編輯車輛資料。
 */
function handleSaveVehicle_(ss, data) {
  var sheet = ss.getSheetByName(SHEETS.VEHICLES);
  var headers = getSheetHeaders_(sheet);
  var now = nowIso_();

  var vehicleId = String(data.vehicleId || '').trim();
  var existing = vehicleId ? findRowByKey_(sheet, headers, 'vehicleId', vehicleId) : null;

  var name = String(data.name !== undefined ? data.name : (existing ? existing.obj.name : '')).trim();
  if (!name) {
    throw new Error('車輛名稱不可為空');
  }

  var rawType = String(data.type !== undefined ? data.type : (existing ? existing.obj.type : '機車')).trim();
  var type = VALID_VEHICLE_TYPES.indexOf(rawType) !== -1 ? rawType : '機車';

  var rawFuel = String(data.fuelType !== undefined ? data.fuelType : (existing ? existing.obj.fuelType : '92')).trim();
  var fuelType = VALID_FUEL_TYPES.indexOf(rawFuel) !== -1 ? rawFuel : '92';

  var record = {
    vehicleId: vehicleId || generateId_('VEH'),
    name: name,
    type: type,
    brand: String(data.brand !== undefined ? data.brand : (existing ? existing.obj.brand : '')).trim(),
    plateNo: String(data.plateNo !== undefined ? data.plateNo : (existing ? existing.obj.plateNo : '')).trim(),
    fuelType: fuelType,
    tankCapacity: toNumberOrEmpty_(data.tankCapacity !== undefined ? data.tankCapacity : (existing ? existing.obj.tankCapacity : '')),
    currentOdometer: toNumberOrEmpty_(data.currentOdometer !== undefined ? data.currentOdometer : (existing ? existing.obj.currentOdometer : 0)),
    isActive: normalizeYN_(data.isActive !== undefined ? data.isActive : (existing ? existing.obj.isActive : 'Y'), 'Y'),
    note: String(data.note !== undefined ? data.note : (existing ? existing.obj.note : '')).trim(),
    updatedAt: now
  };

  upsertRowByKey_(sheet, headers, 'vehicleId', record, existing);
  return { vehicle: record, isNew: !existing };
}

/**
 * 刪除車輛（若帶 cascade: true，一併刪除該車的加油、保養支出、提醒規則）。
 */
function handleDeleteVehicle_(ss, data, rawPayload) {
  var vehicleId = String(data.vehicleId || '').trim();
  if (!vehicleId) {
    throw new Error('缺少 vehicleId');
  }

  var sheet = ss.getSheetByName(SHEETS.VEHICLES);
  var headers = getSheetHeaders_(sheet);
  var deleted = deleteRowsMatching_(sheet, headers, 'vehicleId', vehicleId);
  if (deleted === 0) {
    return { deleted: false, vehicleId: vehicleId, message: '找不到該車輛' };
  }

  var cascadeVal = data.cascade !== undefined ? data.cascade : rawPayload.cascade;
  var cascade = cascadeVal === true || String(cascadeVal).toLowerCase() === 'true' || String(cascadeVal).toUpperCase() === 'Y';
  var cascadeCounts = null;

  if (cascade) {
    var fuelSheet = ss.getSheetByName(SHEETS.FUEL);
    var expSheet = ss.getSheetByName(SHEETS.EXPENSES);
    var remSheet = ss.getSheetByName(SHEETS.REMINDERS);
    cascadeCounts = {
      fuelLogs: deleteRowsMatching_(fuelSheet, getSheetHeaders_(fuelSheet), 'vehicleId', vehicleId),
      expenses: deleteRowsMatching_(expSheet, getSheetHeaders_(expSheet), 'vehicleId', vehicleId),
      reminders: deleteRowsMatching_(remSheet, getSheetHeaders_(remSheet), 'vehicleId', vehicleId)
    };
  }

  return { deleted: true, vehicleId: vehicleId, cascadeCounts: cascadeCounts };
}

/**
 * 新增或修改加油紀錄，並自動觸發 recalculateVehicleFuelStats(vehicleId)。
 */
function handleSaveFuelLog_(ss, tz, data) {
  var sheet = ss.getSheetByName(SHEETS.FUEL);
  var headers = getSheetHeaders_(sheet);

  var logId = String(data.logId || '').trim();
  var existing = logId ? findRowByKey_(sheet, headers, 'logId', logId) : null;
  var oldVehicleId = existing ? String(existing.obj.vehicleId || '').trim() : '';

  var vehicleId = String(data.vehicleId !== undefined ? data.vehicleId : oldVehicleId).trim();
  if (!vehicleId) {
    throw new Error('缺少 vehicleId');
  }

  var dateStr = data.date !== undefined
    ? formatDateYmd_(data.date, tz)
    : (existing ? formatDateYmd_(existing.obj.date, tz) : todayYmd_(tz));
  if (!dateStr) {
    dateStr = todayYmd_(tz);
  }

  var odometer = toNumberOrNull_(data.odometer !== undefined ? data.odometer : (existing ? existing.obj.odometer : ''));
  if (odometer !== null && odometer < 0) {
    throw new Error('里程數不可為負數');
  }
  var cleanOdometer = (odometer !== null && odometer > 0) ? round2_(odometer) : '';

  var unitPrice = toNumberOrNull_(data.unitPrice !== undefined ? data.unitPrice : (existing ? existing.obj.unitPrice : ''));
  var liters = toNumberOrNull_(data.liters !== undefined ? data.liters : (existing ? existing.obj.liters : ''));
  var totalCost = toNumberOrNull_(data.totalCost !== undefined ? data.totalCost : (existing ? existing.obj.totalCost : ''));

  // 自動互補單價／公升數／總金額其中缺漏的一項（避免除以 0）
  if (totalCost === null && unitPrice !== null && liters !== null) {
    totalCost = round2_(unitPrice * liters);
  } else if (liters === null && totalCost !== null && unitPrice !== null && unitPrice > 0) {
    liters = round2_(totalCost / unitPrice);
  } else if (unitPrice === null && totalCost !== null && liters !== null && liters > 0) {
    unitPrice = round2_(totalCost / liters);
  }

  var rawFuel = String(data.fuelType !== undefined ? data.fuelType : (existing ? existing.obj.fuelType : '')).trim();
  var fuelType = VALID_FUEL_TYPES.indexOf(rawFuel) !== -1 ? rawFuel : (rawFuel || '');

  var finalLogId = logId || generateId_('FUEL');
  var record = {
    logId: finalLogId,
    vehicleId: vehicleId,
    date: dateStr,
    odometer: cleanOdometer,
    fuelType: fuelType,
    unitPrice: unitPrice !== null ? round2_(unitPrice) : '',
    liters: liters !== null ? round2_(liters) : '',
    totalCost: totalCost !== null ? round2_(totalCost) : '',
    isFullTank: normalizeYN_(data.isFullTank !== undefined ? data.isFullTank : (existing ? existing.obj.isFullTank : 'Y'), 'Y'),
    isMissedPrev: normalizeYN_(data.isMissedPrev !== undefined ? data.isMissedPrev : (existing ? existing.obj.isMissedPrev : 'N'), 'N'),
    tripDistance: existing ? existing.obj.tripDistance : '',
    kmPerLiter: existing ? existing.obj.kmPerLiter : '',
    costPerKm: existing ? existing.obj.costPerKm : '',
    recordedBy: String(data.recordedBy !== undefined ? data.recordedBy : (existing ? existing.obj.recordedBy : '')).trim(),
    note: String(data.note !== undefined ? data.note : (existing ? existing.obj.note : '')).trim(),
    createdAt: existing && existing.obj.createdAt ? String(existing.obj.createdAt) : nowIso_()
  };

  upsertRowByKey_(sheet, headers, 'logId', record, existing);

  // 若編輯時更換了所屬車輛，舊車也需同步重算油耗與最大里程
  if (oldVehicleId && oldVehicleId !== vehicleId) {
    recalculateVehicleFuelStats(oldVehicleId);
  }
  var statsResult = recalculateVehicleFuelStats(vehicleId);

  // 讀回最新計算後的該筆紀錄
  var refreshed = findRowByKey_(sheet, headers, 'logId', finalLogId);
  var outRecord = refreshed ? normalizeObjectFields_(refreshed.obj, tz, ['date'], ['odometer', 'unitPrice', 'liters', 'totalCost', 'tripDistance', 'kmPerLiter', 'costPerKm']) : record;

  return {
    fuelLog: outRecord,
    isNew: !existing,
    currentOdometer: statsResult.currentOdometer
  };
}

/**
 * 刪除加油紀錄，並自動重算該車油耗與最新里程。
 */
function handleDeleteFuelLog_(ss, data) {
  var logId = String(data.logId || '').trim();
  if (!logId) {
    throw new Error('缺少 logId');
  }

  var sheet = ss.getSheetByName(SHEETS.FUEL);
  var headers = getSheetHeaders_(sheet);
  var existing = findRowByKey_(sheet, headers, 'logId', logId);
  if (!existing) {
    return { deleted: false, logId: logId, message: '找不到該筆加油紀錄' };
  }

  var vehicleId = String(existing.obj.vehicleId || '').trim();
  deleteRowsMatching_(sheet, headers, 'logId', logId);

  var statsResult = vehicleId ? recalculateVehicleFuelStats(vehicleId) : { currentOdometer: null };
  return {
    deleted: true,
    logId: logId,
    vehicleId: vehicleId,
    currentOdometer: statsResult.currentOdometer
  };
}

/**
 * 新增或修改保養與支出紀錄。
 * 若請求中有帶 resetRuleId（字串）或 resetRuleIds（陣列），則一併重置對應保養提醒規則的 lastOdometer 與 lastDate。
 */
function handleSaveExpense_(ss, tz, data, rawPayload) {
  var sheet = ss.getSheetByName(SHEETS.EXPENSES);
  var headers = getSheetHeaders_(sheet);

  var expId = String(data.expId || '').trim();
  var existing = expId ? findRowByKey_(sheet, headers, 'expId', expId) : null;
  var oldVehicleId = existing ? String(existing.obj.vehicleId || '').trim() : '';

  var vehicleId = String(data.vehicleId !== undefined ? data.vehicleId : oldVehicleId).trim();
  if (!vehicleId) {
    throw new Error('缺少 vehicleId');
  }

  var dateStr = data.date !== undefined
    ? formatDateYmd_(data.date, tz)
    : (existing ? formatDateYmd_(existing.obj.date, tz) : todayYmd_(tz));
  if (!dateStr) {
    dateStr = todayYmd_(tz);
  }

  var rawCategory = String(data.category !== undefined ? data.category : (existing ? existing.obj.category : '保養')).trim();
  var category = VALID_EXPENSE_CATEGORIES.indexOf(rawCategory) !== -1 ? rawCategory : '其他';

  var item = String(data.item !== undefined ? data.item : (existing ? existing.obj.item : '')).trim();
  if (!item) {
    throw new Error('請輸入項目名稱');
  }

  var odoVal = toNumberOrNull_(data.odometer !== undefined ? data.odometer : (existing ? existing.obj.odometer : ''));
  var costVal = toNumberOrNull_(data.cost !== undefined ? data.cost : (existing ? existing.obj.cost : 0));

  var record = {
    expId: expId || generateId_('EXP'),
    vehicleId: vehicleId,
    date: dateStr,
    odometer: odoVal !== null ? round2_(odoVal) : '',
    category: category,
    item: item,
    cost: costVal !== null ? round2_(costVal) : 0,
    shop: String(data.shop !== undefined ? data.shop : (existing ? existing.obj.shop : '')).trim(),
    recordedBy: String(data.recordedBy !== undefined ? data.recordedBy : (existing ? existing.obj.recordedBy : '')).trim(),
    note: String(data.note !== undefined ? data.note : (existing ? existing.obj.note : '')).trim(),
    createdAt: existing && existing.obj.createdAt ? String(existing.obj.createdAt) : nowIso_()
  };

  upsertRowByKey_(sheet, headers, 'expId', record, existing);

  // 若帶入 resetRuleId 或 resetRuleIds，批次更新對應保養提醒規則的基準里程與日期
  var resetIds = collectResetRuleIds_(data, rawPayload);
  var resetCount = 0;
  if (resetIds.length > 0) {
    resetCount = resetRemindersByIds_(ss, resetIds, odoVal !== null ? round2_(odoVal) : null, dateStr);
  }

  // 同步最大里程至車輛清單
  if (oldVehicleId && oldVehicleId !== vehicleId) {
    syncVehicleCurrentOdometer_(ss, oldVehicleId);
  }
  var currentOdo = syncVehicleCurrentOdometer_(ss, vehicleId);

  return {
    expense: record,
    isNew: !existing,
    resetRuleCount: resetCount,
    currentOdometer: currentOdo
  };
}

/**
 * 刪除保養與支出紀錄，並重新同步車輛最大里程。
 */
function handleDeleteExpense_(ss, data) {
  var expId = String(data.expId || '').trim();
  if (!expId) {
    throw new Error('缺少 expId');
  }

  var sheet = ss.getSheetByName(SHEETS.EXPENSES);
  var headers = getSheetHeaders_(sheet);
  var existing = findRowByKey_(sheet, headers, 'expId', expId);
  if (!existing) {
    return { deleted: false, expId: expId, message: '找不到該筆支出紀錄' };
  }

  var vehicleId = String(existing.obj.vehicleId || '').trim();
  deleteRowsMatching_(sheet, headers, 'expId', expId);

  var currentOdo = vehicleId ? syncVehicleCurrentOdometer_(ss, vehicleId) : null;
  return {
    deleted: true,
    expId: expId,
    vehicleId: vehicleId,
    currentOdometer: currentOdo
  };
}

/**
 * 新增或修改保養提醒規則。
 */
function handleSaveReminder_(ss, tz, data) {
  var sheet = ss.getSheetByName(SHEETS.REMINDERS);
  var headers = getSheetHeaders_(sheet);

  var ruleId = String(data.ruleId || '').trim();
  var existing = ruleId ? findRowByKey_(sheet, headers, 'ruleId', ruleId) : null;

  var vehicleId = String(data.vehicleId !== undefined ? data.vehicleId : (existing ? existing.obj.vehicleId : '')).trim();
  if (!vehicleId) {
    throw new Error('缺少 vehicleId');
  }

  var item = String(data.item !== undefined ? data.item : (existing ? existing.obj.item : '')).trim();
  if (!item) {
    throw new Error('請輸入提醒項目名稱');
  }

  var lastDateStr = data.lastDate !== undefined
    ? formatDateYmd_(data.lastDate, tz)
    : (existing ? formatDateYmd_(existing.obj.lastDate, tz) : '');

  var record = {
    ruleId: ruleId || generateId_('REM'),
    vehicleId: vehicleId,
    item: item,
    intervalKm: toNumberOrEmpty_(data.intervalKm !== undefined ? data.intervalKm : (existing ? existing.obj.intervalKm : '')),
    intervalDays: toNumberOrEmpty_(data.intervalDays !== undefined ? data.intervalDays : (existing ? existing.obj.intervalDays : '')),
    lastOdometer: toNumberOrEmpty_(data.lastOdometer !== undefined ? data.lastOdometer : (existing ? existing.obj.lastOdometer : '')),
    lastDate: lastDateStr,
    isActive: normalizeYN_(data.isActive !== undefined ? data.isActive : (existing ? existing.obj.isActive : 'Y'), 'Y'),
    note: String(data.note !== undefined ? data.note : (existing ? existing.obj.note : '')).trim()
  };

  upsertRowByKey_(sheet, headers, 'ruleId', record, existing);
  return { reminder: record, isNew: !existing };
}

/**
 * 刪除保養提醒規則。
 */
function handleDeleteReminder_(ss, data) {
  var ruleId = String(data.ruleId || '').trim();
  if (!ruleId) {
    throw new Error('缺少 ruleId');
  }

  var sheet = ss.getSheetByName(SHEETS.REMINDERS);
  var headers = getSheetHeaders_(sheet);
  var deleted = deleteRowsMatching_(sheet, headers, 'ruleId', ruleId);
  return { deleted: deleted > 0, ruleId: ruleId };
}

/**
 * 更新 00_車庫設定（支援 key-value 物件或 [{ settingKey, value, description }] 陣列，批次 setValues 寫回）。
 */
function handleSaveSettings_(ss, data, rawPayload) {
  var sheet = ss.getSheetByName(SHEETS.SETTINGS);
  var headers = getSheetHeaders_(sheet);
  var lastRow = sheet.getLastRow();
  var existingRows = lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, headers.length).getValues() : [];

  var idxKey = headers.indexOf('settingKey');
  var idxVal = headers.indexOf('value');
  var idxDesc = headers.indexOf('description');

  var rowMap = {};
  for (var i = 0; i < existingRows.length; i++) {
    var existingKey = String(existingRows[i][idxKey] || '').trim();
    if (existingKey !== '') {
      rowMap[existingKey] = i;
    }
  }

  var incomingList = [];
  var source = rawPayload.settings !== undefined ? rawPayload.settings : data;

  if (Array.isArray(source)) {
    for (var a = 0; a < source.length; a++) {
      var entry = source[a];
      if (entry && entry.settingKey !== undefined) {
        incomingList.push({
          settingKey: String(entry.settingKey).trim(),
          value: entry.value !== undefined ? entry.value : '',
          description: entry.description
        });
      }
    }
  } else if (source && typeof source === 'object') {
    var keys = Object.keys(source);
    for (var k = 0; k < keys.length; k++) {
      var keyName = String(keys[k]).trim();
      if (keyName === '' || keyName === 'action') {
        continue;
      }
      var val = source[keys[k]];
      if (val && typeof val === 'object' && !Array.isArray(val) && val.value !== undefined) {
        incomingList.push({
          settingKey: keyName,
          value: val.value,
          description: val.description
        });
      } else {
        incomingList.push({
          settingKey: keyName,
          value: val,
          description: undefined
        });
      }
    }
  }

  for (var u = 0; u < incomingList.length; u++) {
    var item = incomingList[u];
    if (!item.settingKey) continue;

    if (rowMap[item.settingKey] !== undefined) {
      var rIdx = rowMap[item.settingKey];
      existingRows[rIdx][idxVal] = item.value;
      if (item.description !== undefined && idxDesc !== -1) {
        existingRows[rIdx][idxDesc] = String(item.description);
      }
    } else {
      var newRow = new Array(headers.length);
      for (var c = 0; c < headers.length; c++) {
        newRow[c] = '';
      }
      newRow[idxKey] = item.settingKey;
      newRow[idxVal] = item.value;
      if (idxDesc !== -1 && item.description !== undefined) {
        newRow[idxDesc] = String(item.description);
      }
      rowMap[item.settingKey] = existingRows.length;
      existingRows.push(newRow);
    }
  }

  if (existingRows.length > 0) {
    sheet.getRange(2, 1, existingRows.length, headers.length).setValues(existingRows);
  }

  var settingsMap = {};
  for (var s = 0; s < existingRows.length; s++) {
    var sk = String(existingRows[s][idxKey] || '').trim();
    if (sk !== '') {
      settingsMap[sk] = parseSettingValue_(existingRows[s][idxVal]);
    }
  }

  return { settings: settingsMap, updatedCount: incomingList.length };
}

/**
 * 批次匯入加油紀錄或保養支出紀錄（單次 setValues 寫入，最後統一重算油耗與最大里程）。
 * 參數：{ importType: 'fuel' | 'expense', vehicleId, records: [...], recalculate: true/false }
 */
function handleBatchImport_(ss, tz, data) {
  var importType = String(data.importType || 'fuel').trim().toLowerCase();
  var vehicleId = String(data.vehicleId || '').trim();
  var records = Array.isArray(data.records) ? data.records : [];
  var shouldRecalc = data.recalculate !== false;

  if (!vehicleId) {
    throw new Error('缺少 vehicleId');
  }
  if (importType !== 'fuel' && importType !== 'expense') {
    throw new Error('不支援的匯入類型：' + importType);
  }
  if (records.length === 0) {
    return {
      importedCount: 0,
      skippedCount: 0,
      importType: importType,
      vehicleId: vehicleId,
      recalculated: false,
      currentOdometer: null
    };
  }

  var now = nowIso_();
  var sheetName = importType === 'fuel' ? SHEETS.FUEL : SHEETS.EXPENSES;
  var sheet = ss.getSheetByName(sheetName);
  var headers = getSheetHeaders_(sheet);
  var rowsToAppend = [];
  var skippedCount = 0;

  for (var i = 0; i < records.length; i++) {
    var rec = records[i];
    if (!rec || typeof rec !== 'object') {
      skippedCount++;
      continue;
    }

    var dateStr = formatDateYmd_(rec.date, tz) || todayYmd_(tz);

    if (importType === 'fuel') {
      var odometer = toNumberOrNull_(rec.odometer);
      if (odometer !== null && odometer < 0) {
        skippedCount++;
        continue;
      }
      var cleanBatchOdo = (odometer !== null && odometer > 0) ? round2_(odometer) : '';

      var unitPrice = toNumberOrNull_(rec.unitPrice);
      var liters = toNumberOrNull_(rec.liters);
      var totalCost = toNumberOrNull_(rec.totalCost);

      // 三選二自動互補
      if (totalCost === null && unitPrice !== null && liters !== null) {
        totalCost = round2_(unitPrice * liters);
      } else if (liters === null && totalCost !== null && unitPrice !== null && unitPrice > 0) {
        liters = round2_(totalCost / unitPrice);
      } else if (unitPrice === null && totalCost !== null && liters !== null && liters > 0) {
        unitPrice = round2_(totalCost / liters);
      }

      var rawFuel = String(rec.fuelType || '').trim();
      var fuelType = VALID_FUEL_TYPES.indexOf(rawFuel) !== -1 ? rawFuel : (rawFuel || '');

      rowsToAppend.push(objectToRow_({
        logId: String(rec.logId || '').trim() || generateId_('FUEL'),
        vehicleId: vehicleId,
        date: dateStr,
        odometer: cleanBatchOdo,
        fuelType: fuelType,
        unitPrice: unitPrice !== null ? round2_(unitPrice) : '',
        liters: liters !== null ? round2_(liters) : '',
        totalCost: totalCost !== null ? round2_(totalCost) : '',
        isFullTank: normalizeYN_(rec.isFullTank, 'Y'),
        isMissedPrev: normalizeYN_(rec.isMissedPrev, 'N'),
        tripDistance: '',
        kmPerLiter: '',
        costPerKm: '',
        recordedBy: String(rec.recordedBy || '').trim(),
        note: String(rec.note || '').trim(),
        createdAt: now
      }, headers));
    } else {
      var item = String(rec.item || '').trim();
      if (!item) {
        skippedCount++;
        continue;
      }
      var rawCat = String(rec.category || '保養').trim();
      var category = VALID_EXPENSE_CATEGORIES.indexOf(rawCat) !== -1 ? rawCat : '其他';
      var expOdo = toNumberOrNull_(rec.odometer);
      var expCost = toNumberOrNull_(rec.cost);

      rowsToAppend.push(objectToRow_({
        expId: String(rec.expId || '').trim() || generateId_('EXP'),
        vehicleId: vehicleId,
        date: dateStr,
        odometer: expOdo !== null ? round2_(expOdo) : '',
        category: category,
        item: item,
        cost: expCost !== null ? round2_(expCost) : 0,
        shop: String(rec.shop || '').trim(),
        recordedBy: String(rec.recordedBy || '').trim(),
        note: String(rec.note || '').trim(),
        createdAt: now
      }, headers));
    }
  }

  if (rowsToAppend.length > 0) {
    var startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, rowsToAppend.length, headers.length).setValues(rowsToAppend);
  }

  var currentOdo = null;
  if (shouldRecalc) {
    if (importType === 'fuel') {
      var statsRes = recalculateVehicleFuelStats(vehicleId);
      currentOdo = statsRes.currentOdometer;
    } else {
      currentOdo = syncVehicleCurrentOdometer_(ss, vehicleId);
    }
  }

  return {
    importedCount: rowsToAppend.length,
    skippedCount: skippedCount,
    importType: importType,
    vehicleId: vehicleId,
    recalculated: shouldRecalc,
    currentOdometer: currentOdo
  };
}

/**
 * 機車小幫手 / 通用加油紀錄高速批次匯入（防重複＋單次 setValues＋只呼叫一次重算）。
 * 參數：{ vehicleId, recordedBy, logs: [{ date, odometer, fuelType, unitPrice, liters, totalCost, isFullTank, isMissedPrev, note }] }
 * 回傳：{ addedCount, skippedCount, vehicleId, currentOdometer }
 */
function handleBatchImportFuelLogs_(ss, tz, data) {
  var vehicleId = String(data.vehicleId || '').trim();
  var defaultRecordedBy = String(data.recordedBy || '').trim();
  var logs = Array.isArray(data.logs) ? data.logs : [];

  if (!vehicleId) {
    throw new Error('缺少 vehicleId');
  }
  if (logs.length === 0) {
    return { addedCount: 0, skippedCount: 0, vehicleId: vehicleId, currentOdometer: null };
  }

  var sheet = ss.getSheetByName(SHEETS.FUEL);
  var headers = getSheetHeaders_(sheet);

  // 建立現有紀錄防重複索引：同一 vehicleId + date + odometer（空白里程以 NO_ODO + totalCost 區分）
  var existingKeys = {};
  if (sheet.getLastRow() > 1) {
    var idxVid = headers.indexOf('vehicleId');
    var idxDate = headers.indexOf('date');
    var idxOdo = headers.indexOf('odometer');
    var idxCost = headers.indexOf('totalCost');
    var existingVals = sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getValues();
    for (var e = 0; e < existingVals.length; e++) {
      var rVid = idxVid !== -1 ? String(existingVals[e][idxVid] || '').trim() : '';
      if (rVid !== vehicleId) continue;
      var rDate = idxDate !== -1 ? formatDateYmd_(existingVals[e][idxDate], tz) : '';
      var rOdo = idxOdo !== -1 ? toNumberOrNull_(existingVals[e][idxOdo]) : null;
      var rCost = idxCost !== -1 ? toNumberOrNull_(existingVals[e][idxCost]) : null;
      if (!rDate) continue;
      if (rOdo !== null && rOdo > 0) {
        existingKeys[rDate + '|' + round2_(rOdo)] = true;
      } else {
        existingKeys[rDate + '|NO_ODO|' + round2_(rCost !== null ? rCost : 0)] = true;
      }
    }
  }

  var now = nowIso_();
  var rowsToAppend = [];
  var skippedCount = 0;

  for (var i = 0; i < logs.length; i++) {
    var rec = logs[i];
    if (!rec || typeof rec !== 'object') {
      skippedCount++;
      continue;
    }

    var dateStr = formatDateYmd_(rec.date, tz);
    var odometer = toNumberOrNull_(rec.odometer);
    if (!dateStr || (odometer !== null && odometer < 0)) {
      skippedCount++;
      continue;
    }

    var unitPrice = toNumberOrNull_(rec.unitPrice);
    var liters = toNumberOrNull_(rec.liters);
    var totalCost = toNumberOrNull_(rec.totalCost);

    // 三選二自動互補（若 liters 為 null 或 <= 0 且有總額與單價，自動反推）
    if ((liters === null || liters <= 0) && totalCost !== null && unitPrice !== null && unitPrice > 0) {
      liters = round2_(totalCost / unitPrice);
    } else if (totalCost === null && unitPrice !== null && liters !== null) {
      totalCost = round2_(unitPrice * liters);
    } else if ((unitPrice === null || unitPrice <= 0) && totalCost !== null && liters !== null && liters > 0) {
      unitPrice = round2_(totalCost / liters);
    }

    var hasValidOdo = odometer !== null && odometer > 0;
    var cleanOdo = hasValidOdo ? round2_(odometer) : '';
    var dupKey = hasValidOdo
      ? (dateStr + '|' + cleanOdo)
      : (dateStr + '|NO_ODO|' + round2_(totalCost !== null ? totalCost : 0));
    if (existingKeys[dupKey]) {
      skippedCount++;
      continue;
    }
    existingKeys[dupKey] = true;

    var rawFuel = String(rec.fuelType || '').trim();
    var fuelType = VALID_FUEL_TYPES.indexOf(rawFuel) !== -1 ? rawFuel : (rawFuel || '');

    rowsToAppend.push(objectToRow_({
      logId: generateId_('FUEL'),
      vehicleId: vehicleId,
      date: dateStr,
      odometer: cleanOdo,
      fuelType: fuelType,
      unitPrice: unitPrice !== null ? round2_(unitPrice) : '',
      liters: liters !== null ? round2_(liters) : '',
      totalCost: totalCost !== null ? round2_(totalCost) : '',
      isFullTank: normalizeYN_(rec.isFullTank, 'Y'),
      isMissedPrev: normalizeYN_(rec.isMissedPrev, 'N'),
      tripDistance: '',
      kmPerLiter: '',
      costPerKm: '',
      recordedBy: String(rec.recordedBy !== undefined ? rec.recordedBy : defaultRecordedBy).trim(),
      note: String(rec.note || '').trim(),
      createdAt: now
    }, headers));
  }

  var currentOdo = null;
  if (rowsToAppend.length > 0) {
    var startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, rowsToAppend.length, headers.length).setValues(rowsToAppend);
    // 全部寫入完成後，只呼叫一次重算歷史油耗與最大里程
    var statsRes = recalculateVehicleFuelStats(vehicleId);
    currentOdo = statsRes.currentOdometer;
  }

  return {
    addedCount: rowsToAppend.length,
    skippedCount: skippedCount,
    vehicleId: vehicleId,
    currentOdometer: currentOdo
  };
}

/**
 * 機車小幫手 / 通用保養支出高速批次匯入（防重複＋單次 setValues＋同步較大里程）。
 * 參數：{ vehicleId, recordedBy, expenses: [{ date, odometer, category, item, cost, shop, note }] }
 * 回傳：{ addedCount, skippedCount, vehicleId, currentOdometer }
 */
function handleBatchImportExpenses_(ss, tz, data) {
  var vehicleId = String(data.vehicleId || '').trim();
  var defaultRecordedBy = String(data.recordedBy || '').trim();
  var expenses = Array.isArray(data.expenses) ? data.expenses : [];

  if (!vehicleId) {
    throw new Error('缺少 vehicleId');
  }
  if (expenses.length === 0) {
    return { addedCount: 0, skippedCount: 0, vehicleId: vehicleId, currentOdometer: null };
  }

  var sheet = ss.getSheetByName(SHEETS.EXPENSES);
  var headers = getSheetHeaders_(sheet);

  // 建立現有紀錄防重複索引：同一 vehicleId + date + item + cost
  var existingKeys = {};
  if (sheet.getLastRow() > 1) {
    var idxVid = headers.indexOf('vehicleId');
    var idxDate = headers.indexOf('date');
    var idxItem = headers.indexOf('item');
    var idxCost = headers.indexOf('cost');
    var existingVals = sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getValues();
    for (var e = 0; e < existingVals.length; e++) {
      var rVid = idxVid !== -1 ? String(existingVals[e][idxVid] || '').trim() : '';
      if (rVid !== vehicleId) continue;
      var rDate = idxDate !== -1 ? formatDateYmd_(existingVals[e][idxDate], tz) : '';
      var rItem = idxItem !== -1 ? String(existingVals[e][idxItem] || '').trim() : '';
      var rCost = idxCost !== -1 ? toNumberOrNull_(existingVals[e][idxCost]) : 0;
      if (rDate && rItem) {
        existingKeys[rDate + '|' + rItem + '|' + round2_(rCost !== null ? rCost : 0)] = true;
      }
    }
  }

  var now = nowIso_();
  var rowsToAppend = [];
  var skippedCount = 0;
  var maxNewOdo = null;

  for (var i = 0; i < expenses.length; i++) {
    var rec = expenses[i];
    if (!rec || typeof rec !== 'object') {
      skippedCount++;
      continue;
    }

    var dateStr = formatDateYmd_(rec.date, tz);
    var item = String(rec.item || '').trim();
    if (!dateStr || !item) {
      skippedCount++;
      continue;
    }

    var costVal = toNumberOrNull_(rec.cost);
    var roundedCost = round2_(costVal !== null && costVal >= 0 ? costVal : 0);
    var dupKey = dateStr + '|' + item + '|' + roundedCost;
    if (existingKeys[dupKey]) {
      skippedCount++;
      continue;
    }
    existingKeys[dupKey] = true;

    var odoVal = toNumberOrNull_(rec.odometer);
    var roundedOdo = odoVal !== null && odoVal >= 0 ? round2_(odoVal) : 0;
    if (maxNewOdo === null || roundedOdo > maxNewOdo) {
      maxNewOdo = roundedOdo;
    }

    var rawCat = String(rec.category || '保養').trim();
    var category = VALID_EXPENSE_CATEGORIES.indexOf(rawCat) !== -1 ? rawCat : '其他';

    rowsToAppend.push(objectToRow_({
      expId: generateId_('EXP'),
      vehicleId: vehicleId,
      date: dateStr,
      odometer: roundedOdo,
      category: category,
      item: item,
      cost: roundedCost,
      shop: String(rec.shop || '').trim(),
      recordedBy: String(rec.recordedBy !== undefined ? rec.recordedBy : defaultRecordedBy).trim(),
      note: String(rec.note || '').trim(),
      createdAt: now
    }, headers));
  }

  var currentOdo = null;
  if (rowsToAppend.length > 0) {
    var startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, rowsToAppend.length, headers.length).setValues(rowsToAppend);

    // 若新紀錄最大里程大於車輛目前 currentOdometer，同步更新 01_車輛清單
    if (maxNewOdo !== null && maxNewOdo > 0) {
      var vehiclesSheet = ss.getSheetByName(SHEETS.VEHICLES);
      if (vehiclesSheet && vehiclesSheet.getLastRow() > 1) {
        var vHeaders = getSheetHeaders_(vehiclesSheet);
        var vIdxId = vHeaders.indexOf('vehicleId');
        var vIdxOdo = vHeaders.indexOf('currentOdometer');
        var vIdxUpd = vHeaders.indexOf('updatedAt');
        if (vIdxId !== -1 && vIdxOdo !== -1) {
          var vRows = vehiclesSheet.getRange(2, 1, vehiclesSheet.getLastRow() - 1, vHeaders.length).getValues();
          for (var v = 0; v < vRows.length; v++) {
            if (String(vRows[v][vIdxId] || '').trim() === vehicleId) {
              var existingOdo = toNumberOrNull_(vRows[v][vIdxOdo]) || 0;
              if (maxNewOdo > existingOdo) {
                vRows[v][vIdxOdo] = maxNewOdo;
                if (vIdxUpd !== -1) vRows[v][vIdxUpd] = nowIso_();
                vehiclesSheet.getRange(2 + v, 1, 1, vHeaders.length).setValues([vRows[v]]);
                currentOdo = maxNewOdo;
              } else {
                currentOdo = existingOdo;
              }
              break;
            }
          }
        }
      }
    }
  }

  return {
    addedCount: rowsToAppend.length,
    skippedCount: skippedCount,
    vehicleId: vehicleId,
    currentOdometer: currentOdo
  };
}

/**
 * 重新計算指定車輛或全部車輛的歷史油耗與最新總里程。
 * 參數：{ vehicleId?: string }（未指定則重算所有車輛）
 */
function handleRecalculateAll_(ss, data) {
  var targetVid = data && data.vehicleId ? String(data.vehicleId).trim() : '';
  var vehicleIds = [];

  if (targetVid) {
    vehicleIds.push(targetVid);
  } else {
    var seen = {};
    var vehSheet = ss.getSheetByName(SHEETS.VEHICLES);
    if (vehSheet && vehSheet.getLastRow() > 1) {
      var vHeaders = getSheetHeaders_(vehSheet);
      var vIdx = vHeaders.indexOf('vehicleId');
      if (vIdx !== -1) {
        var vRows = vehSheet.getRange(2, 1, vehSheet.getLastRow() - 1, vHeaders.length).getValues();
        for (var i = 0; i < vRows.length; i++) {
          var vid = String(vRows[i][vIdx] || '').trim();
          if (vid && !seen[vid]) {
            seen[vid] = true;
            vehicleIds.push(vid);
          }
        }
      }
    }
    var fuelSheet = ss.getSheetByName(SHEETS.FUEL);
    if (fuelSheet && fuelSheet.getLastRow() > 1) {
      var fHeaders = getSheetHeaders_(fuelSheet);
      var fIdx = fHeaders.indexOf('vehicleId');
      if (fIdx !== -1) {
        var fRows = fuelSheet.getRange(2, 1, fuelSheet.getLastRow() - 1, fHeaders.length).getValues();
        for (var j = 0; j < fRows.length; j++) {
          var fVid = String(fRows[j][fIdx] || '').trim();
          if (fVid && !seen[fVid]) {
            seen[fVid] = true;
            vehicleIds.push(fVid);
          }
        }
      }
    }
  }

  var results = [];
  for (var k = 0; k < vehicleIds.length; k++) {
    results.push(recalculateVehicleFuelStats(vehicleIds[k]));
  }

  return {
    vehicleCount: results.length,
    results: results
  };
}

/**
 * 批次重置指定的保養提醒規則（更新 lastOdometer 與 lastDate）。
 */
function resetRemindersByIds_(ss, ruleIds, odometer, dateStr) {
  var sheet = ss.getSheetByName(SHEETS.REMINDERS);
  if (!sheet || sheet.getLastRow() <= 1) {
    return 0;
  }

  var headers = getSheetHeaders_(sheet);
  var idxRuleId = headers.indexOf('ruleId');
  var idxLastOdo = headers.indexOf('lastOdometer');
  var idxLastDate = headers.indexOf('lastDate');
  if (idxRuleId === -1) {
    return 0;
  }

  var idLookup = {};
  for (var i = 0; i < ruleIds.length; i++) {
    var rid = String(ruleIds[i] || '').trim();
    if (rid) idLookup[rid] = true;
  }

  var numRows = sheet.getLastRow() - 1;
  var rows = sheet.getRange(2, 1, numRows, headers.length).getValues();
  var modified = 0;

  for (var r = 0; r < rows.length; r++) {
    var currentId = String(rows[r][idxRuleId] || '').trim();
    if (idLookup[currentId]) {
      if (odometer !== null && idxLastOdo !== -1) {
        rows[r][idxLastOdo] = odometer;
      }
      if (dateStr && idxLastDate !== -1) {
        rows[r][idxLastDate] = dateStr;
      }
      modified++;
    }
  }

  if (modified > 0) {
    sheet.getRange(2, 1, numRows, headers.length).setValues(rows);
  }

  return modified;
}

/**
 * 蒐集請求中的 resetRuleId / resetRuleIds。
 */
function collectResetRuleIds_(data, rawPayload) {
  var ids = [];
  var single = data.resetRuleId !== undefined ? data.resetRuleId : rawPayload.resetRuleId;
  var list = data.resetRuleIds !== undefined ? data.resetRuleIds : rawPayload.resetRuleIds;

  if (single !== undefined && single !== null && String(single).trim() !== '') {
    ids.push(String(single).trim());
  }
  if (Array.isArray(list)) {
    for (var i = 0; i < list.length; i++) {
      var val = String(list[i] || '').trim();
      if (val !== '' && ids.indexOf(val) === -1) {
        ids.push(val);
      }
    }
  }
  return ids;
}

// ==================== 資料表讀寫與格式輔助函式 ====================

function getSheetHeaders_(sheet) {
  var lastCol = sheet.getLastColumn();
  if (lastCol <= 0) {
    return [];
  }
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });
}

function readSheetObjects_(sheet, tz, dateFields, numericFields) {
  if (!sheet || sheet.getLastRow() <= 1) {
    return [];
  }

  var headers = getSheetHeaders_(sheet);
  var numRows = sheet.getLastRow() - 1;
  var values = sheet.getRange(2, 1, numRows, headers.length).getValues();
  var out = [];

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var isEmptyRow = true;
    var obj = {};

    for (var c = 0; c < headers.length; c++) {
      var colName = headers[c];
      if (!colName) continue;
      var cellVal = row[c];
      if (cellVal !== '' && cellVal !== null && cellVal !== undefined) {
        isEmptyRow = false;
      }
      obj[colName] = cellVal;
    }

    if (!isEmptyRow) {
      out.push(normalizeObjectFields_(obj, tz, dateFields || [], numericFields || []));
    }
  }

  return out;
}

function normalizeObjectFields_(obj, tz, dateFields, numericFields) {
  var result = {};
  var keys = Object.keys(obj);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    var v = obj[k];
    if (dateFields.indexOf(k) !== -1) {
      result[k] = formatDateYmd_(v, tz);
    } else if (numericFields.indexOf(k) !== -1) {
      var num = toNumberOrNull_(v);
      result[k] = num !== null ? round2_(num) : '';
    } else if (v instanceof Date) {
      result[k] = Utilities.formatDate(v, tz, "yyyy-MM-dd'T'HH:mm:ssXXX");
    } else {
      result[k] = v === null || v === undefined ? '' : v;
    }
  }
  return result;
}

function findRowByKey_(sheet, headers, keyCol, keyVal) {
  if (!sheet || sheet.getLastRow() <= 1) {
    return null;
  }
  var keyIdx = headers.indexOf(keyCol);
  if (keyIdx === -1) {
    return null;
  }

  var target = String(keyVal).trim();
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getValues();

  for (var i = 0; i < values.length; i++) {
    if (String(values[i][keyIdx] || '').trim() === target) {
      var obj = {};
      for (var c = 0; c < headers.length; c++) {
        if (headers[c]) {
          obj[headers[c]] = values[i][c];
        }
      }
      return { rowNumber: 2 + i, obj: obj };
    }
  }
  return null;
}

function upsertRowByKey_(sheet, headers, keyCol, recordObj, existing) {
  var rowValues = objectToRow_(recordObj, headers);
  if (existing && existing.rowNumber >= 2) {
    sheet.getRange(existing.rowNumber, 1, 1, headers.length).setValues([rowValues]);
  } else {
    sheet.getRange(sheet.getLastRow() + 1, 1, 1, headers.length).setValues([rowValues]);
  }
}

/**
 * 批次刪除指定欄位等於 targetValue 的所有資料列（避免逐列 deleteRow 逾時）。
 */
function deleteRowsMatching_(sheet, headers, keyCol, targetValue) {
  if (!sheet || sheet.getLastRow() <= 1) {
    return 0;
  }
  var keyIdx = headers.indexOf(keyCol);
  if (keyIdx === -1) {
    return 0;
  }

  var target = String(targetValue).trim();
  var numRows = sheet.getLastRow() - 1;
  var values = sheet.getRange(2, 1, numRows, headers.length).getValues();
  var keptRows = [];
  var deletedCount = 0;

  for (var i = 0; i < values.length; i++) {
    if (String(values[i][keyIdx] || '').trim() === target) {
      deletedCount++;
    } else {
      keptRows.push(values[i]);
    }
  }

  if (deletedCount === 0) {
    return 0;
  }

  // 先清除舊資料區，再一次寫回保留的資料列並移除多餘空白列
  // （注意：凍結首列時 Google Sheets 禁止刪除所有非凍結列，故至少保留第 2 列）
  sheet.getRange(2, 1, numRows, headers.length).clearContent();
  if (keptRows.length > 0) {
    sheet.getRange(2, 1, keptRows.length, headers.length).setValues(keptRows);
  }
  var removeStart = 2 + keptRows.length;
  var removeCount = numRows - keptRows.length;
  var maxDeletable = Math.max(0, sheet.getMaxRows() - 2);
  var safeDeleteCount = Math.min(removeCount, maxDeletable);
  if (safeDeleteCount > 0) {
    sheet.deleteRows(removeStart, safeDeleteCount);
  }

  return deletedCount;
}

function objectToRow_(obj, headers) {
  var row = new Array(headers.length);
  for (var c = 0; c < headers.length; c++) {
    var colName = headers[c];
    var val = obj[colName];
    row[c] = val === undefined || val === null ? '' : val;
  }
  return row;
}

function setRowValue_(row, headers, colName, value) {
  var idx = headers.indexOf(colName);
  if (idx !== -1) {
    row[idx] = value;
  }
}

// ==================== 數值、日期與回應工具函式 ====================

function parseRequestBody_(e) {
  if (!e || !e.postData || !e.postData.contents) {
    throw new Error('缺少 POST 內容');
  }
  var raw = String(e.postData.contents).trim();
  if (!raw) {
    throw new Error('POST 內容為空');
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error('無法解析 JSON 內容：' + errorMessage_(err));
  }
}

function extractPayloadData_(payload) {
  if (payload && payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    return payload.data;
  }
  var clone = {};
  var keys = Object.keys(payload || {});
  for (var i = 0; i < keys.length; i++) {
    if (keys[i] !== 'action') {
      clone[keys[i]] = payload[keys[i]];
    }
  }
  return clone;
}

function toNumberOrNull_(val) {
  if (val === null || val === undefined || val === '') {
    return null;
  }
  if (typeof val === 'number') {
    return isFinite(val) ? val : null;
  }
  var cleaned = String(val).replace(/,/g, '').trim();
  if (cleaned === '') {
    return null;
  }
  var num = Number(cleaned);
  return isFinite(num) ? num : null;
}

function toNumberOrEmpty_(val) {
  var num = toNumberOrNull_(val);
  return num !== null ? round2_(num) : '';
}

function round2_(num) {
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function parseSettingValue_(val) {
  if (typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  var str = String(val === null || val === undefined ? '' : val).trim();
  if (str !== '' && /^-?\d+(\.\d+)?$/.test(str)) {
    var num = Number(str);
    if (isFinite(num)) {
      return num;
    }
  }
  return str;
}

function normalizeYN_(val, defaultVal) {
  if (val === true || val === 1) return 'Y';
  if (val === false || val === 0) return 'N';
  var s = String(val === null || val === undefined ? '' : val).trim().toUpperCase();
  if (s === 'Y' || s === 'YES' || s === 'TRUE' || s === '1' || s === '是') return 'Y';
  if (s === 'N' || s === 'NO' || s === 'FALSE' || s === '0' || s === '否') return 'N';
  return defaultVal || 'N';
}

function formatDateYmd_(val, tz) {
  if (val === null || val === undefined || val === '') {
    return '';
  }
  if (val instanceof Date) {
    return Utilities.formatDate(val, tz || 'Asia/Taipei', 'yyyy-MM-dd');
  }
  var s = String(val).trim();
  if (!s) return '';
  // 已符合 yyyy-MM-dd 或 yyyy/MM/dd 時直接正規化
  var m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (m) {
    var mm = m[2].length === 1 ? '0' + m[2] : m[2];
    var dd = m[3].length === 1 ? '0' + m[3] : m[3];
    return m[1] + '-' + mm + '-' + dd;
  }
  var parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    return Utilities.formatDate(parsed, tz || 'Asia/Taipei', 'yyyy-MM-dd');
  }
  return s;
}

function todayYmd_(tz) {
  return Utilities.formatDate(new Date(), tz || 'Asia/Taipei', 'yyyy-MM-dd');
}

function nowIso_() {
  return new Date().toISOString();
}

function generateId_(prefix) {
  var raw = Utilities.getUuid().replace(/-/g, '').substring(0, 8).toUpperCase();
  return prefix + '-' + raw;
}

function errorMessage_(err) {
  if (!err) return '未知錯誤';
  return err.message ? String(err.message) : String(err);
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
