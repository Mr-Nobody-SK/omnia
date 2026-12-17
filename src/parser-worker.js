import { parseZipOrOfficeBytes, parseSpreadsheetBytes, parseCsvText } from './parsers.js';

self.onmessage = async (event) => {
  const { id, action, payload } = event.data || {};
  try {
    let result;
    if (action === 'zip_or_office') {
      result = await parseZipOrOfficeBytes(payload.bytes, payload.resp);
    } else if (action === 'spreadsheet') {
      result = await parseSpreadsheetBytes(payload.bytes, payload.formatLabel);
    } else if (action === 'csv') {
      result = parseCsvText(payload.text, payload.isTsv, payload.maxRows || 5000);
    } else {
      throw new Error(`Unknown parser action: ${action}`);
    }
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message ? err.message : String(err) });
  }
};
