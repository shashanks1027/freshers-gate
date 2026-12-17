/**
 * Fresher's Day passes: runs inside the registration Google Sheet.
 *
 * On every form submission (and every 5 minutes as a backup) it:
 *   1. gives each new registrant a secret pass code ("Pass code" column)
 *      and a link to their pass page ("Pass link" column),
 *   2. sends the whole roster (name, USN, attending, hash of the code) to the gate server.
 * Rows answered "No" are kept and turned red by the sheet's conditional formatting.
 *
 * Install: create an Apps Script project, paste this file, set SYNC_KEY and SHEET_ID,
 * then run setup() once and approve the permissions.
 */
const SERVER = 'https://freshers-gate.onrender.com';
const SYNC_KEY = 'PASTE_SYNC_KEY_HERE';
const SHEET_NAME = 'Form responses 1';
const SHEET_ID = '1d_BYW3Sjh9FDPk0yj7stpWczyU0vfyN4Mk9YSB06O6A';

function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  const ss = SpreadsheetApp.openById(SHEET_ID);
  ScriptApp.newTrigger('onRegistration').forSpreadsheet(ss.getId()).onFormSubmit().create();
  ScriptApp.newTrigger('syncPasses').timeBased().everyMinutes(5).create();
  syncPasses();
}

function onOpen() {
  // Only works when the script is attached to the sheet.
  SpreadsheetApp.getUi().createMenu("Fresher's Day")
    .addItem('Sync passes now', 'syncPasses')
    .addToUi();
}

function onRegistration(e) { syncPasses(); }

function syncPasses() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_NAME);
    const lastRow = sh.getLastRow();
    let headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
    const find = function (re) { return headers.findIndex(function (h) { return re.test(h.trim()); }); };
    ['Pass code', 'Pass link'].forEach(function (name) {
      if (headers.findIndex(function (h) { return h.trim() === name; }) < 0) {
        sh.getRange(1, headers.length + 1).setValue(name).setFontWeight('bold');
        headers.push(name);
      }
    });
    const cName = find(/^name$/i), cUsn = find(/^usn$/i), cAtt = find(/coming/i);
    const cCode = find(/^pass code$/i), cLink = find(/^pass link$/i);
    if (cName < 0 || cUsn < 0) throw new Error('Name or USN column not found');
    if (lastRow < 2) return;

    const rows = sh.getRange(2, 1, lastRow - 1, headers.length).getValues();

    // Keep any code a USN already has, so passes already sent stay valid.
    const codeByUsn = {};
    rows.forEach(function (r) {
      const usn = cleanUsn(r[cUsn]);
      const code = String(r[cCode] || '').trim();
      if (usn && code && !codeByUsn[usn]) codeByUsn[usn] = code;
    });

    const codeCol = [], linkCol = [], roster = {};
    rows.forEach(function (r) {
      const usn = cleanUsn(r[cUsn]);
      if (!usn) { codeCol.push([r[cCode]]); linkCol.push([r[cLink]]); return; }
      let code = codeByUsn[usn];
      if (!code) { code = 'FD26|' + usn + '|' + newToken(); codeByUsn[usn] = code; }
      const token = code.split('|')[2];
      codeCol.push([code]);
      linkCol.push([SERVER + '/p/' + usn + '.' + token]);
      roster[usn] = {   // a later row for the same USN updates name / answer
        hash: sha256Hex(code),
        usn: usn,
        name: String(r[cName]).trim(),
        attending: cAtt < 0 || String(r[cAtt]).trim().toLowerCase() !== 'no'
      };
    });
    sh.getRange(2, cCode + 1, codeCol.length, 1).setValues(codeCol);
    sh.getRange(2, cLink + 1, linkCol.length, 1).setValues(linkCol);
    SpreadsheetApp.flush();

    const passes = Object.keys(roster).map(function (k) { return roster[k]; });
    const res = UrlFetchApp.fetch(SERVER + '/api/sync', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'X-Sync-Key': SYNC_KEY },
      payload: JSON.stringify({ passes: passes }),
      muteHttpExceptions: true
    });
    console.log('Sync ' + res.getResponseCode() + ': ' + res.getContentText());
  } finally {
    lock.releaseLock();
  }
}

function cleanUsn(v) {
  const s = String(v || '').replace(/\s+/g, '').toUpperCase();
  return /^[A-Z0-9]{1,20}$/.test(s) ? s : '';
}

function newToken() {
  const seed = Utilities.getUuid() + Utilities.getUuid() + Date.now() + Math.random();
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, seed))
    .replace(/=+$/, '').slice(0, 22);
}

function sha256Hex(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}
