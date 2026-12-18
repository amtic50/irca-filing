/**
 * IRCA Filing — combined traffic cop (Google Apps Script)
 * ======================================================
 * ONE script routes BOTH WhatsApp intakes, by group:
 *   - Testing Reports group 120363025473496794@g.us (Temp Backlog):
 *       every message is FORWARDED untouched to the live IRCA Testing
 *       Reports intake script (OLD_TR_EXEC_URL below). That script still
 *       does all its own work (dedupe, reading, Master Register rows,
 *       photos) exactly as today. This script never stores, edits or
 *       re-processes testing messages; it only passes them on.
 *   - Filing group 120363417791345927@g.us (new IRCA Filing group):
 *       each photo (JPG) or document (PDF) is saved into the
 *       "Inbox — New Arrivals" Drive folder and one row is appended to
 *       the "IRCA Filing Register" sheet (Register tab, Status = New).
 *       It does NOT decide which office file a letter belongs to —
 *       that is the filer step (Muse scheduled job / the app).
 *   - Any other group: ignored, never stored.
 *
 * doGet / doPost also serve the IRCA Filing app (GitHub Pages PWA):
 *   action=state    -> { inbox, documents }
 *   action=approve  -> file an inbox document into its suggested file
 *   action=move     -> move a filed document to a different file
 *   action=upload   -> save an app upload (JPG converted to PDF) + row
 *   action=addFile  -> add a new file index entry (Drive folder + Files row)
 *
 * SETUP — fill in CONFIG, then deploy as a web app (Execute as Me,
 * Who has access: Anyone), run setupCheck() in the editor, then run
 * linkServerToSheet() ONCE to point GoalparaBot's webhook at this script.
 *   - FILING_GROUP_JID is set (new filing group, given by Amit).
 *   - OLD_TR_EXEC_URL: the live IRCA Testing Reports intake script's
 *     /exec URL — that is the current GoalparaBot webhook URL. Find it
 *     in the live Testing Reports script (editor) or from the current
 *     webhook settings. The webhook is NOT repointed until this is set.
 *   - EVOLUTION_API_KEY: copy the CURRENT key from the live Testing
 *     Reports script's CONFIG. The key in old logs is stale (returns 401).
 *   - To revert: run revertWebhook() here (points the webhook back at
 *     OLD_TR_EXEC_URL), or run linkServerToSheet() in the old Testing
 *     Reports script. The old Field Reports script and Sheet are never
 *     touched by this script.
 */

// ---------------------------------------------------------------- CONFIG ---
var CONFIG = {
  // Register sheet (created 18 Dec 2026)
  SPREADSHEET_ID: '183ER6LcRe8J6aZ8zG7XM3kYahqjG1Ic_Zu2JZA_n-bg',
  REGISTER_TAB: 'Register',
  FILES_TAB: 'Files',
  // Drive (created 18 Dec 2026)
  ROOT_FOLDER_ID: '1p4h4YCZ_NURVhYC0GTZFiKdPWKeYZ1VC',
  INBOX_FOLDER_ID: '14wXCxEG_F9BYBA6nqXpWrT5omcRLcHcw',
  // WhatsApp groups — do not mix them up.
  FILING_GROUP_JID: '120363417791345927@g.us',    // NEW filing group (Amit, 18 Dec 2026)
  TESTING_GROUP_JID: '120363025473496794@g.us',   // Temp Backlog — Testing Reports
  // >>> FILL IN: live IRCA Testing Reports intake script /exec URL
  // (the current GoalparaBot webhook URL). Forwarding stops safely if blank.
  OLD_TR_EXEC_URL: '',
  // Evolution API (Render service apdcl-wa-api, instance GoalparaBot)
  EVOLUTION_BASE_URL: 'https://apdcl-wa-api.onrender.com',
  EVOLUTION_INSTANCE: 'GoalparaBot',
  // >>> FILL IN: CURRENT Evolution API key, copied from the live Testing
  // Reports script's CONFIG. The key in old logs is stale (401).
  EVOLUTION_API_KEY: ''
};

// Register columns (1-based): A Date, B Sender, C Source type, D Original file
// link, E Letter No., F Subject, G Suggested file, H Status, I Filed Drive
// link, J Corrected file, K Notes.
var STATUS = { NEW: 'New', FILED: 'Filed', MANUAL: 'Needs manual pick', CORRECTED: 'Corrected' };

// ------------------------------------------------------------- ROUTING ---
// Pure routing decision, used by doPost and by routeCheck().
// Returns 'filing', 'testing', 'app' or 'ignored'.
function routeFor(remoteJid, hasAppAction) {
  if (hasAppAction) return 'app';
  if (remoteJid === CONFIG.FILING_GROUP_JID) return 'filing';
  if (remoteJid === CONFIG.TESTING_GROUP_JID) return 'testing';
  return 'ignored';
}

// ------------------------------------------------------- WEBHOOK (doPost) ---
// Two kinds of POST arrive here:
//   - the app: a JSON body with an `action` field (approve / move / upload / addFile)
//   - Evolution: a WhatsApp webhook payload with a `data` field
// They are told apart by the body, never by guessing.
function doPost(e) {
  var rawBody = (e && e.postData) ? e.postData.contents : '';
  var body = {};
  try { body = JSON.parse(rawBody); } catch (err) { /* fall through */ }
  if (body.action === 'approve' || body.action === 'move' ||
      body.action === 'upload' || body.action === 'addFile') {
    try {
      return jsonOut(handleAppPost(body));
    } catch (err) {
      return jsonOut({ ok: false, error: String(err) });
    }
  }
  try {
    var data = body.data || {};
    var key = data.key || {};
    var remoteJid = key.remoteJid || '';
    var route = routeFor(remoteJid, false);
    if (route === 'testing') {
      return jsonOut(forwardToTestingReports(rawBody));
    }
    if (route !== 'filing') {
      return jsonOut({ ok: true, ignored: 'not a filing or testing group' });
    }
    var msgId = key.id || '';
    if (!msgId || alreadySeen(msgId)) {
      return jsonOut({ ok: true, ignored: 'duplicate or no id' });
    }
    var msg = data.message || {};
    var media = msg.imageMessage || msg.documentMessage || null;
    if (!media) {
      return jsonOut({ ok: true, ignored: 'no photo or document' });
    }
    var isImage = !!msg.imageMessage;
    var mime = (media.mimetype || '').toLowerCase();
    var ext = isImage ? 'jpg' : (mime.indexOf('pdf') > -1 ? 'pdf' : 'bin');
    if (!isImage && ext === 'bin') {
      return jsonOut({ ok: true, ignored: 'document is not a PDF' });
    }
    var bytes = downloadMedia(data, key);
    if (!bytes) {
      return jsonOut({ ok: false, error: 'media download failed' });
    }
    var stamp = new Date((data.messageTimestamp || Date.now() / 1000) * 1000);
    var dateStr = Utilities.formatDate(stamp, 'Asia/Kolkata', 'dd/MM/yyyy HH:mm');
    var sender = data.pushName || remoteJid;
    var fileName = Utilities.formatDate(stamp, 'Asia/Kolkata', 'yyyy-MM-dd_HHmm')
      + '_' + msgId.replace(/[^A-Za-z0-9]/g, '').slice(-8) + '.' + ext;
    var folder = DriveApp.getFolderById(CONFIG.INBOX_FOLDER_ID);
    var file = folder.createFile(Utilities.newBlob(bytes, isImage ? 'image/jpeg' : 'application/pdf', fileName));
    var sheet = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID).getSheetByName(CONFIG.REGISTER_TAB);
    sheet.appendRow([dateStr, sender, ext.toUpperCase(), file.getUrl(), '', '', '', STATUS.NEW, '', '', '']);
    markSeen(msgId);
    return jsonOut({ ok: true, filed: fileName, row: sheet.getLastRow() });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  }
}

// Forward a Testing Reports group message untouched to the live Testing
// Reports intake script, which still does all its own work exactly as
// today. This script does NOT dedupe, store or re-process it — the old
// script's own dedupe applies. Returns the old script's answer.
function forwardToTestingReports(rawBody) {
  if (!CONFIG.OLD_TR_EXEC_URL) {
    return { ok: false, error: 'testing reports forward URL not set — message not forwarded' };
  }
  var res = UrlFetchApp.fetch(CONFIG.OLD_TR_EXEC_URL, {
    method: 'post',
    contentType: 'application/json',
    payload: rawBody,
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  var text = res.getContentText() || '';
  var upstream = null;
  try { upstream = JSON.parse(text); } catch (err) { upstream = text; }
  if (code !== 200) {
    return { ok: false, error: 'forward failed', code: code, upstream: upstream };
  }
  return { ok: true, forwarded: true, code: code, upstream: upstream };
}

// ---------------------------------------------------------- APP API (doGet) ---
// The app calls:  GET ?action=state  -> { inbox: [...], documents: [...] }
// (action=register is kept as an alias returning the same state.)
function doGet(e) {
  var p = (e && e.parameter) || {};
  var action = p.action || 'state';
  try {
    if (action === 'state' || action === 'register') return jsonOut(getState());
    if (action === 'approve' || action === 'correct') return jsonOut(fileInboxRow(p, action === 'correct'));
    if (action === 'upload') return jsonOut({ ok: false, error: 'upload uses POST' });
    return jsonOut({ ok: false, error: 'unknown action' });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  }
}

// App POSTs (JSON body, Content-Type text/plain):
//   { action:'approve', id, fileIndex }              -> file an inbox document
//   { action:'move', id, fromIndex, toIndex }        -> move a filed document
//   { action:'upload', name, mimeType, dataBase64,
//     title, letterNo, docDate, fileIndex }          -> save an app upload
//   { action:'addFile', index, subject, fileNo }    -> add a new file entry
// `id` is the Register row number, as returned by getState().
function handleAppPost(body) {
  if (body.action === 'approve') {
    return fileInboxRow({ row: body.id, file: body.fileIndex }, false);
  }
  if (body.action === 'move') {
    return moveFiledDoc(body.id, body.fromIndex, body.toIndex);
  }
  if (body.action === 'addFile') {
    return addFileIndex(body);
  }
  if (body.action === 'upload') {
    var bytes = Utilities.base64Decode(body.dataBase64 || '');
    var name = body.name || 'upload';
    var isJpg = /\.jpe?g$/i.test(name) || body.mimeType === 'image/jpeg';
    var folder = folderForFile(body.fileIndex);
    var blob = Utilities.newBlob(bytes, isJpg ? 'image/jpeg' : 'application/pdf', name);
    var saved = isJpg ? folder.createFile(jpgToPdf(blob, name)) : folder.createFile(blob);
    var sheet = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID).getSheetByName(CONFIG.REGISTER_TAB);
    var dateStr = body.docDate || Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd/MM/yyyy HH:mm');
    sheet.appendRow([dateStr, 'App upload', isJpg ? 'JPG' : 'PDF', saved.getUrl(),
      body.letterNo || '', body.title || '', body.fileIndex || '', STATUS.FILED,
      saved.getUrl(), '', 'Filed from app']);
    return { ok: true, link: saved.getUrl(), row: sheet.getLastRow() };
  }
  return { ok: false, error: 'unknown action' };
}

// Add a new file index entry: creates the Drive subfolder under the IRCA
// Filing root and adds the row to the Files tab. Refuses duplicates.
function addFileIndex(body) {
  var index = String(body.index || '').trim();
  var subject = String(body.subject || '').trim();
  var fileNo = String(body.fileNo || '').trim();
  if (!index || !subject || !fileNo) {
    return { ok: false, error: 'index, subject and file number are required' };
  }
  var ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  var files = ss.getSheetByName(CONFIG.FILES_TAB).getDataRange().getValues();
  for (var i = 1; i < files.length; i++) {
    if (String(files[i][0]) === index) {
      return { ok: false, error: 'file index already exists: ' + index };
    }
  }
  var folder = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID)
    .createFolder(index + ' — ' + subject);
  var link = folder.getUrl();
  ss.getSheetByName(CONFIG.FILES_TAB)
    .appendRow([index, subject, fileNo, folder.getId(), link]);
  return { ok: true, file: { index: index, subject: subject, fileNo: fileNo,
    folderId: folder.getId(), folderLink: link } };
}

// State for the app: inbox = rows with Status New / Needs manual pick;
// documents = rows with Status Filed / Corrected.
function getState() {
  var reg = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID)
    .getSheetByName(CONFIG.REGISTER_TAB).getDataRange().getValues();
  var inbox = [], documents = [];
  for (var i = 1; i < reg.length; i++) {
    var r = reg[i];
    var doc = { id: String(i + 1), date: r[0], received: r[0], sender: r[1],
      via: r[1] || 'WhatsApp', type: r[2], originalLink: r[3],
      letterNo: r[4], subject: r[5], title: r[5] || r[4] || 'Document',
      docDate: r[0], suggested: r[6], why: r[10] || '',
      fileIndex: r[9] || r[6] || '', driveLink: r[8] || r[3] };
    if (r[7] === STATUS.NEW || r[7] === STATUS.MANUAL) inbox.push(doc);
    else if (r[7] === STATUS.FILED || r[7] === STATUS.CORRECTED) documents.push(doc);
  }
  return { ok: true, inbox: inbox, documents: documents };
}

// Move a filed document to another file: moves the Drive file and corrects
// the Register row (Status = Corrected, Corrected file = new index).
function moveFiledDoc(id, fromIndex, toIndex) {
  var rowNum = Number(id);
  if (!rowNum || !toIndex) return { ok: false, error: 'id and toIndex are required' };
  var sheet = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID).getSheetByName(CONFIG.REGISTER_TAB);
  var row = sheet.getRange(rowNum, 1, 1, 11).getValues()[0];
  var filedId = fileIdFromLink(row[8] || row[3] || '');
  if (!filedId) return { ok: false, error: 'no filed file on that row' };
  var file = DriveApp.getFileById(filedId);
  var folder = folderForFile(toIndex);
  moveFileTo(file, folder);
  sheet.getRange(rowNum, 7).setValue(toIndex);                    // G Suggested file
  sheet.getRange(rowNum, 8).setValue(STATUS.CORRECTED);           // H Status
  sheet.getRange(rowNum, 9).setValue(file.getUrl());              // I Filed Drive link
  sheet.getRange(rowNum, 10).setValue(toIndex);                   // J Corrected file
  return { ok: true, link: file.getUrl(), row: rowNum, file: toIndex };
}

// ------------------------------------------------------------- APP HELPERS ---
function getRegister() {
  var ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  var reg = ss.getSheetByName(CONFIG.REGISTER_TAB);
  var files = ss.getSheetByName(CONFIG.FILES_TAB);
  var regVals = reg.getDataRange().getValues();
  var fileVals = files.getDataRange().getValues();
  var rows = [];
  for (var i = 1; i < regVals.length; i++) {
    rows.push({ row: i + 1, date: regVals[i][0], sender: regVals[i][1],
      type: regVals[i][2], originalLink: regVals[i][3], letterNo: regVals[i][4],
      subject: regVals[i][5], suggested: regVals[i][6], status: regVals[i][7],
      filedLink: regVals[i][8], corrected: regVals[i][9], notes: regVals[i][10] });
  }
  var fileList = [];
  for (var j = 1; j < fileVals.length; j++) {
    fileList.push({ index: fileVals[j][0], subject: fileVals[j][1],
      fileNo: fileVals[j][2], folderId: fileVals[j][3], folderLink: fileVals[j][4] });
  }
  return { ok: true, files: fileList, rows: rows };
}

// Move an inbox document into its file. `row` = Register row number (2-based),
// `file` = file index like 'Tech-9'. If the original is a JPG it is converted
// to PDF at filing time; the Inbox original is then trashed.
function fileInboxRow(p, isCorrection) {
  var rowNum = Number(p.row);
  var fileIndex = p.file || '';
  if (!rowNum || !fileIndex) return { ok: false, error: 'row and file are required' };
  var ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  var sheet = ss.getSheetByName(CONFIG.REGISTER_TAB);
  var row = sheet.getRange(rowNum, 1, 1, 11).getValues()[0];
  var origLink = row[3] || '';
  var origId = fileIdFromLink(origLink);
  if (!origId) return { ok: false, error: 'no original file on that row' };
  var orig = DriveApp.getFileById(origId);
  var folder = folderForFile(fileIndex);
  var saved;
  if (/\.jpe?g$/i.test(orig.getName()) || orig.getMimeType() === 'image/jpeg') {
    saved = folder.createFile(jpgToPdf(orig.getBlob(), orig.getName()));
    orig.setTrashed(true);
  } else {
    saved = orig;
    moveFileTo(orig, folder);
  }
  sheet.getRange(rowNum, 7).setValue(fileIndex);                       // G Suggested file
  sheet.getRange(rowNum, 8).setValue(isCorrection ? STATUS.CORRECTED : STATUS.FILED);
  sheet.getRange(rowNum, 9).setValue(saved.getUrl());                  // I Filed Drive link
  if (isCorrection) sheet.getRange(rowNum, 10).setValue(fileIndex);    // J Corrected file
  return { ok: true, link: saved.getUrl(), row: rowNum, file: fileIndex };
}

// ------------------------------------------------------------- DRIVE HELPERS ---
function folderForFile(fileIndex) {
  var ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  var files = ss.getSheetByName(CONFIG.FILES_TAB).getDataRange().getValues();
  for (var i = 1; i < files.length; i++) {
    if (String(files[i][0]) === String(fileIndex)) {
      return DriveApp.getFolderById(files[i][3]);
    }
  }
  throw new Error('unknown file index: ' + fileIndex);
}

function moveFileTo(file, folder) {
  var parents = file.getParents();
  while (parents.hasNext()) file.removeFromFolder(parents.next());
  file.moveTo(folder);
}

function fileIdFromLink(link) {
  var m = String(link).match(/\/d\/([^\/\?]+)/) || String(link).match(/[?&]id=([^&]+)/);
  return m ? m[1] : '';
}

// JPG -> PDF: place the photo on a blank document page and export as PDF.
function jpgToPdf(jpgBlob, name) {
  var doc = DocumentApp.create('tmp-filing-' + new Date().getTime());
  doc.getBody().appendImage(jpgBlob);
  doc.saveAndClose();
  var pdf = DriveApp.getFileById(doc.getId()).getAs('application/pdf');
  pdf.setName(name.replace(/\.jpe?g$/i, '.pdf'));
  DriveApp.getFileById(doc.getId()).setTrashed(true);
  return pdf;
}

// ---------------------------------------------------------- EVOLUTION HELPERS ---
function downloadMedia(data, key) {
  var url = CONFIG.EVOLUTION_BASE_URL.replace(/\/$/, '')
    + '/chat/getBase64FromMediaMessage/' + encodeURIComponent(CONFIG.EVOLUTION_INSTANCE);
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { apikey: CONFIG.EVOLUTION_API_KEY },
    payload: JSON.stringify({ message: { key: key, message: data.message } }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) return null;
  var out = JSON.parse(res.getContentText());
  var b64 = out.base64 || (out.data && out.data.base64) || '';
  return b64 ? Utilities.base64Decode(b64) : null;
}

// Point the Evolution webhook at THIS script's web-app URL, so both groups
// flow through this one router. Run ONCE, only after OLD_TR_EXEC_URL and the
// Evolution key are filled in and setupCheck() passes. Testing Reports
// intake keeps working through the forward; the old script is untouched.
// To revert: run revertWebhook() here, or linkServerToSheet() in the old
// Testing Reports script.
function linkServerToSheet() {
  var execUrl = ScriptApp.getService().getUrl();
  if (!execUrl) throw new Error('Deploy this script as a web app first, then run linkServerToSheet again.');
  if (!CONFIG.OLD_TR_EXEC_URL) throw new Error('Fill in OLD_TR_EXEC_URL first — without it, testing messages would have nowhere to go.');
  var url = CONFIG.EVOLUTION_BASE_URL.replace(/\/$/, '')
    + '/webhook/set/' + encodeURIComponent(CONFIG.EVOLUTION_INSTANCE);
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { apikey: CONFIG.EVOLUTION_API_KEY },
    payload: JSON.stringify({ webhook: { enabled: true, url: execUrl,
      webhook_by_events: false, webhook_base64: false,
      events: ['MESSAGES_UPSERT'] } }),
    muteHttpExceptions: true
  });
  return { code: res.getResponseCode(), body: res.getContentText(), execUrl: execUrl };
}

// One-step revert: point the webhook back at the live Testing Reports
// intake script, restoring exactly how it is today.
function revertWebhook() {
  if (!CONFIG.OLD_TR_EXEC_URL) throw new Error('OLD_TR_EXEC_URL is not set — nothing to revert to.');
  var url = CONFIG.EVOLUTION_BASE_URL.replace(/\/$/, '')
    + '/webhook/set/' + encodeURIComponent(CONFIG.EVOLUTION_INSTANCE);
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { apikey: CONFIG.EVOLUTION_API_KEY },
    payload: JSON.stringify({ webhook: { enabled: true, url: CONFIG.OLD_TR_EXEC_URL,
      webhook_by_events: false, webhook_base64: false,
      events: ['MESSAGES_UPSERT'] } }),
    muteHttpExceptions: true
  });
  return { code: res.getResponseCode(), body: res.getContentText(), revertedTo: CONFIG.OLD_TR_EXEC_URL };
}

// ------------------------------------------------------------- SELF CHECKS ---
function alreadySeen(msgId) {
  return PropertiesService.getScriptProperties().getProperty('seen:' + msgId) === '1';
}
function markSeen(msgId) {
  PropertiesService.getScriptProperties().setProperty('seen:' + msgId, '1');
}

// Run in the editor (no WhatsApp, no webhook): checks the Sheet, the Files
// tab entries, the Inbox folder, and that both group JIDs, the forward URL
// and the Evolution settings are filled in.
function setupCheck() {
  var ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  var files = ss.getSheetByName(CONFIG.FILES_TAB).getDataRange().getValues();
  var inbox = DriveApp.getFolderById(CONFIG.INBOX_FOLDER_ID);
  return { sheet: ss.getName(), filesTabRows: files.length - 1,
    inboxFolder: inbox.getName(),
    filingGroupSet: !!CONFIG.FILING_GROUP_JID,
    testingGroupSet: !!CONFIG.TESTING_GROUP_JID,
    forwardUrlSet: !!CONFIG.OLD_TR_EXEC_URL,
    evolutionSet: !!(CONFIG.EVOLUTION_BASE_URL && CONFIG.EVOLUTION_API_KEY && CONFIG.EVOLUTION_INSTANCE) };
}

// Dry-run the routing decisions on sample payloads (no network calls,
// nothing is stored): filing group -> filing, testing group -> forward,
// any other group -> ignored, app post -> app handler.
function routeCheck() {
  return {
    filing: routeFor(CONFIG.FILING_GROUP_JID, false),
    testing: routeFor(CONFIG.TESTING_GROUP_JID, false),
    unknownGroup: routeFor('120363000000000000@g.us', false),
    appPost: routeFor('', true),
    filingGroup: CONFIG.FILING_GROUP_JID,
    testingGroup: CONFIG.TESTING_GROUP_JID,
    forwardUrlSet: !!CONFIG.OLD_TR_EXEC_URL
  };
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
