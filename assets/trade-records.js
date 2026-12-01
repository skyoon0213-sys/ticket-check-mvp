'use strict';

const columns = [
  ['공연', /^(?:공연(?:명)?|행사명|공연 제목)\s*[:：]\s*(.+)$/i],
  ['회차', /^(?:회차|공연일시|공연 일시|공연일|공연 날짜|일시|날짜)\s*[:：]\s*(.+)$/i],
  ['좌석', /^(?:좌석(?: 정보)?|자리)\s*[:：]\s*(.+)$/i],
  ['양도가', /^(?:양도가|양도 금액|거래 금액|거래가|가격|금액)\s*[:：]\s*(.+)$/i],
  ['전달 기한', /^(?:전달 기한|전달기한|양도 기한|전달 예정)\s*[:：]\s*(.+)$/i],
];
const sources = { listing: '양도글', dm: 'DM', booking: '예매 자료' };
const issuerDomains = {
  nol: ['nol.yanolja.com', 'tickets.interpark.com'],
  ticketlink: ['www.ticketlink.co.kr', 'ticketlink.co.kr'],
  yes24: ['ticket.yes24.com'],
  melon: ['ticket.melon.com'],
};
const evidenceTypes = {
  listing: '양도글', dm: '거래 조건이 담긴 DM', booking: '예매 자료',
  payment: '이체내역', transfer: '양도 수락 화면', followup: '추가 대화·안내',
};
const unlabelledSeat = /(?:[A-Z가-힣0-9]{1,4}\s*구역\s*)?\d{1,3}\s*열\s*\d{1,4}\s*번/gi;
const fileTypes = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'application/pdf': 'pdf' };
const maximumFileSize = 5 * 1024 * 1024;
const formatDate = new Intl.DateTimeFormat('ko-KR', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul',
});

function normalize(label, value) {
  const clean = value.normalize('NFKC').toLowerCase().trim();
  if (label === '양도가') {
    const digits = clean.match(/^₩?\s*([\d,]+)\s*원?$/);
    if (digits) return String(Number(digits[1].replaceAll(',', '')));
    const man = clean.match(/^(\d+(?:\.\d+)?)\s*만\s*원?$/);
    if (man) return String(Number(man[1]) * 10000);
  }
  if (label === '회차' || label === '전달 기한') {
    const date = clean.match(/^(?:(?:\d{4})\s*(?:년\s*|[./-]\s*))?(\d{1,2})\s*(?:월\s*|[./-]\s*)(\d{1,2})\s*일?\s*(?:\([^()]{1,5}\))?\s*(?:(오전|오후)\s*)?(\d{1,2})(?::(\d{2})|\s*시\s*(?:(\d{1,2})\s*분?)?)?\s*$/);
    if (date) {
      const [, month, day, period, hour, colonMinute, wordMinute] = date;
      const hh = period ? Number(hour) % 12 + (period === '오후' ? 12 : 0) : Number(hour);
      const year = clean.match(/^(\d{4})\s*(?:년|[./-])/);
      const mm = Number(colonMinute ?? wordMinute ?? 0);
      const dateYear = year ? Number(year[1]) : null;
      const parsed = new Date(Date.UTC(dateYear ?? 2000, Number(month) - 1, Number(day)));
      if (parsed.getUTCMonth() + 1 === Number(month) && parsed.getUTCDate() === Number(day) &&
          (period ? Number(hour) >= 1 && Number(hour) <= 12 : hh <= 23) && mm <= 59) {
        return JSON.stringify({ year: dateYear, month: Number(month), day: Number(day), hh, mm });
      }
    }
  }
  return clean.replace(/\s+/g, '');
}

function equivalent(label, left, right) {
  const a = normalize(label, left);
  const b = normalize(label, right);
  if ((label === '회차' || label === '전달 기한') && a.startsWith('{"year":') && b.startsWith('{"year":')) {
    const dateA = JSON.parse(a);
    const dateB = JSON.parse(b);
    if (dateA.year === null || dateB.year === null) dateA.year = dateB.year = null;
    return JSON.stringify(dateA) === JSON.stringify(dateB);
  }
  return a === b;
}

function readField(text, label, pattern, source) {
  const matches = text.split(/\r?\n/).map(line => line.trim().match(pattern)?.[1].trim()).filter(Boolean);
  if (!matches.length && label === '양도가' && source !== 'booking') {
    // A quoted amount must have a sale or transfer context. Do not treat booking face value as the resale price.
    const inferred = Array.from(text.matchAll(/(?:양도(?:가|비|금액)?|판매가|거래가)\s*(?:는|은|에)?\s*([\d,]+(?:\.\d+)?\s*만\s*원?|[\d,]+\s*원)/g), m => m[1].trim());
    matches.push(...inferred);
  }
  if (!matches.length && label === '좌석') matches.push(...(text.match(unlabelledSeat) || []));
  return [...new Set(matches.map(value => value.slice(0, 180)))];
}

function compareTrade(input) {
  return columns.map(([label, pattern]) => {
    const entries = Object.entries(sources).flatMap(([key, source]) => {
      if (key === 'booking' && (label === '양도가' || label === '전달 기한')) return [];
      return readField(input[key] || '', label, pattern, key).map(value => ({ key, source, value }));
    });
    const ambiguous = entries.some(entry => entries.some(other =>
      entry.key === other.key && !equivalent(label, entry.value, other.value)));
    const differs = entries.some(entry => entries.some(other => !equivalent(label, entry.value, other.value)));
    const count = new Set(entries.map(entry => entry.key)).size;
    return { label, entries, status: ambiguous ? '추가 확인' : count < 2 ? '자료 부족' : differs ? '불일치' : '입력값 일치' };
  });
}

function inspectLinks(input) {
  const domains = Object.hasOwn(issuerDomains, input.issuer) ? issuerDomains[input.issuer] : undefined;
  const messages = [input.listing, input.dm].filter(Boolean).join('\n');
  const candidates = [input.link?.trim(), ...messages.matchAll(/https?:\/\/[^\s<>"']+/gi)].filter(Boolean);
  const results = [...new Set(candidates.map(value => String(Array.isArray(value) ? value[0] : value)
    .replace(/[),.!?\]]+$/, '')))].slice(0, 5).map(value => {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password || url.port) {
        return { title: '링크 형식 확인', detail: 'HTTPS 주소인지 확인하고, 공식 앱이나 홈페이지에서 직접 접속해 보세요.' };
      }
      const match = domains?.includes(url.hostname);
      return { title: !domains ? '예매처 미선택' : match ? '예매처 주소 일부 확인' : '예매처 주소와 다름',
        detail: url.hostname + (match ? ' · 선택한 예매처 도메인과 일치해요. 링크의 내용은 확인 범위 밖이에요.' :
          ' · 공식 예매처에서 결제나 양도 요청을 다시 확인해 주세요.') };
    } catch {
      return { title: '링크를 읽지 못했어요', detail: 'https://로 시작하는 주소를 확인해 주세요.' };
    }
  });
  if (/인증\s*(?:번호|코드).{0,24}(?:알려|보내|입력|공유)/s.test(messages)) {
    results.push({ title: '인증번호 요청 표현', detail: '인증번호는 상대에게 공유하지 말고 공식 앱에서만 입력하세요.' });
  }
  if (/(?:안전\s*결제|수수료|확인용|결제\s*오류).{0,25}(?:추가\s*입금|재입금|다시\s*송금)/s.test(messages)) {
    results.push({ title: '추가 입금 요청 표현', detail: '공식 결제 기록부터 확인해 주세요.' });
  }
  return results;
}

function openDraftDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('ticketcheck-records', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('blocked'));
  });
}

async function draftStorage(mode, key, draft) {
  const db = await openDraftDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('drafts', mode === 'read' ? 'readonly' : 'readwrite');
      const store = transaction.objectStore('drafts');
      const request = mode === 'read' ? store.get(key) : mode === 'save' ? store.put(draft, key) : store.delete(key);
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '시각 없음' : formatDate.format(date);
}

function blankRecord() {
  return {
    recordId: crypto.randomUUID(), fields: {}, attachments: {}, events: [], receipt: null, example: false,
  };
}

function readReport(draft) {
  const report = element('article');
  report.append(element('h1', '티켓체크 거래 기록'),
    element('p', (draft.example ? '가상 예시 · ' : '') + '생성 ' + formatTime(Date.now()) + ' (한국 시간)'),
    element('p', '거래 ID ' + draft.recordId),
    element('p', '제출 자료의 내용과 사용자 입력을 정리한 참고 기록입니다. 예매처 연동 상태는 준비 중입니다.'));
  report.append(element('h2', '입금 전 자료 대조'));
  const comparison = element('ul');
  for (const item of compareTrade(draft.fields)) {
    comparison.append(element('li', item.label + ' · ' + item.status +
      (item.entries.length ? ' — ' + item.entries.map(entry => entry.source + ' ' + entry.value).join(' / ') : '')));
  }
  for (const link of inspectLinks(draft.fields)) comparison.append(element('li', link.title + ' · ' + link.detail));
  report.append(comparison, element('h2', '거래 타임라인'));
  const timeline = element('ol');
  for (const event of draft.events.slice().sort((a, b) => a.at.localeCompare(b.at))) {
    timeline.append(element('li', formatTime(event.at) + ' · 사용자 입력 · ' + event.note));
  }
  if (draft.receipt) timeline.append(element('li', formatTime(draft.receipt.received_at) + ' · 서버 접수 · ' + draft.receipt.receipt_id));
  report.append(timeline.childElementCount ? timeline : element('p', '등록된 타임라인이 없어요.'), element('h2', '첨부자료 목록'));
  const fileList = element('ul');
  for (const [key, label] of Object.entries(evidenceTypes)) {
    const attachment = draft.attachments[key];
    const item = element('li', label + (attachment ? ' · ' + attachment.file.name : ' · 미제출'));
    if (attachment) item.append(element('small', 'SHA-256 ' + attachment.sha256));
    fileList.append(item);
  }
  report.append(fileList, element('p', '해시는 파일을 비교하는 값이에요. 서버 접수 시각과 파일 해시는 자료 속 사실이나 티켓 진위를 확인하는 자료가 아니에요.'));
  return report;
}

function useReportDownload(blob, fileName) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function initTradeRecords(document, window, scriptURL) {
  const $ = id => document.getElementById(id);
  const form = $('record-form');
  const compareMessage = $('record-compare-message');
  const fieldNames = Object.keys(sources).concat('issuer', 'link');
  const fileInputs = new Map();
  const receiptSessions = new WeakMap();
  const loginDraftKey = 'ticket-record-login-draft';
  let ocrSource = null;
  let draft = blankRecord();
  let userId = window.ticketRecordSession()?.userId;
  let localLoaded = false;
  let busy = false;
  let epoch = 0;
  let revision = 0;
  const pendingFiles = new Set();
  const storageKey = () => userId || 'guest';
  const status = message => { $('record-status').textContent = message; };
  const formValues = () => Object.fromEntries(fieldNames.map(name => [name, $('record-' + name).value.trim()]));
  const hasWork = fields => Object.values(fields).some(Boolean) || Object.keys(draft.attachments).length || draft.events.length;
  const setButtons = () => {
    for (const action of ['save', 'receipt', 'print', 'download', 'reset', 'sample']) {
      $('record-' + action).disabled = busy || pendingFiles.size > 0;
    }
    $('record-login').hidden = Boolean(userId);
    $('record-list-receipts').hidden = !userId;
    $('record-list-receipts').disabled = busy;
    $('record-login').disabled = busy || pendingFiles.size > 0;
    for (const { scan, remove } of fileInputs.values()) scan.disabled = remove.disabled = busy;
  };

  function renderEvidence() {
    for (const [key, { input, name, remove, scan }] of fileInputs) {
      const attachment = draft.attachments[key];
      name.textContent = attachment ? attachment.file.name : '미제출';
      input.hidden = Boolean(attachment);
      remove.hidden = !attachment;
      scan.hidden = !attachment || !sources[key] || !attachment.file.type.startsWith('image/');
    }
  }

  function renderEvents() {
    const rows = draft.events.slice().sort((a, b) => a.at.localeCompare(b.at)).map(event => {
      const row = element('li');
      const remove = element('button', '삭제', 'text-btn small');
      remove.type = 'button';
      remove.setAttribute('aria-label', '이 기록 삭제');
      remove.onclick = () => {
        ++revision;
        draft.events = draft.events.filter(item => item.id !== event.id);
        renderEvents();
      };
      row.append(element('time', formatTime(event.at)), element('span', event.note), remove);
      return row;
    });
    $('record-events').replaceChildren(...rows);
  }

  function renderReceipt() {
    $('record-receipt-info').hidden = !draft.receipt;
    $('record-receipt-info').textContent = draft.receipt ?
      '첨부 접수 완료 · ' + formatTime(draft.receipt.received_at) + ' · ' + draft.receipt.receipt_id : '';
  }

  function renderDraft() {
    ocrSource = null;
    $('record-ocr-preview').hidden = true;
    $('record-ocr-text').value = '';
    for (const name of fieldNames) $('record-' + name).value = draft.fields[name] || '';
    $('record-findings').hidden = true;
    compareMessage.hidden = true;
    renderEvidence();
    renderEvents();
    renderReceipt();
    setButtons();
  }

  function showComparison() {
    const fields = formValues();
    if (![fields.listing, fields.dm, fields.booking, fields.link].some(Boolean)) {
      compareMessage.hidden = false;
      compareMessage.textContent = '양도글, DM, 예매 자료, 링크 중 하나를 입력해 주세요.';
      $('record-listing').focus();
      return;
    }
    compareMessage.hidden = true;
    const comparison = compareTrade(fields);
    $('record-result-intro').textContent = comparison.filter(item => item.status === '불일치').length + '개 항목이 서로 달라요. 아래 근거를 보고 확인해 주세요.';
    const items = comparison.map(item => [
      item.label + ' · ' + item.status,
      item.entries.map(entry => entry.source + ' ' + entry.value).join(' / ') || '아직 읽을 수 있는 내용이 없어요.',
    ]);
    items.push(...inspectLinks(fields).map(result => [result.title, result.detail]));
    $('record-results').replaceChildren(...items.map(([title, detail]) => {
      const row = element('li');
      row.append(element('strong', title), element('span', detail));
      return row;
    }));
    $('record-findings').hidden = false;
    status('');
    $('record-findings-title').focus();
  }

  async function withRecord(action, requireContent = true) {
    if (busy || pendingFiles.size > 0) return;
    draft.fields = formValues();
    if (requireContent && !hasWork(draft.fields)) {
      status('먼저 거래 자료나 타임라인을 추가해 주세요.');
      return;
    }
    busy = true;
    setButtons();
    try { await action(); }
    catch { status('작업을 완료하지 못했어요. 잠시 후 다시 시도해 주세요.'); }
    finally { busy = false; setButtons(); }
  }

  async function recoverDraft(pendingLogin = false) {
    const requestEpoch = epoch;
    const requestRevision = revision;
    const key = storageKey();
    try {
      let restored;
      if (pendingLogin) {
        const pending = await draftStorage('read', 'guest');
        if (pending?.recordId === window.sessionStorage.getItem(loginDraftKey)) restored = pending;
        window.sessionStorage.removeItem(loginDraftKey);
      }
      restored ??= await draftStorage('read', key);
      if (requestEpoch !== epoch || requestRevision !== revision) return;
      if (restored) { draft = restored; status('이 브라우저에 저장한 거래를 불러왔어요.'); }
      renderDraft();
    } catch {
      if (requestEpoch === epoch) status('브라우저 저장을 사용할 수 없어요. 작업 후 파일로 내려받아 주세요.');
    }
  }

  for (const [key, label] of Object.entries(evidenceTypes)) {
    const row = element('li');
    const caption = element('label', label);
    const input = document.createElement('input');
    const controls = element('div');
    const name = element('span', '미제출', 'small muted');
    const remove = element('button', '빼기', 'text-btn small');
    const scan = element('button', '글자 읽기', 'text-btn small');
    scan.type = 'button';
    scan.hidden = true;
    scan.setAttribute('aria-label', label + ' 이미지 글자 읽기');
    input.type = 'file';
    input.id = 'record-file-' + key;
    input.accept = Object.keys(fileTypes).join(',');
    caption.htmlFor = input.id;
    remove.type = 'button';
    remove.setAttribute('aria-label', label + ' 첨부 빼기');
    remove.hidden = true;
    scan.onclick = () => withRecord(async () => {
      if (window.location.protocol === 'file:') {
        status('파일을 바로 열면 이미지 글자를 읽을 수 없어요. 글자를 직접 붙여 넣거나 공개 사이트에서 다시 시도해 주세요.');
        return;
      }
      const ownerEpoch = epoch;
      $('record-ocr-preview').hidden = true;
      status('이미지 글자를 읽고 있어요. 처음에는 시간이 조금 걸려요.');
      const bitmap = await createImageBitmap(draft.attachments[key].file);
      try {
        if (bitmap.width * bitmap.height > 10_000_000) {
          status('가로·세로가 더 작은 이미지로 다시 첨부해 주세요.');
          return;
        }
        const ocrPath = new URL('./vendor/ocr/', scriptURL);
        const { default: Tesseract } = await import(new URL('tesseract.mjs', ocrPath).href);
        let timedOut = false;
        let timer;
        const ready = Tesseract.createWorker('kor+eng', 1, {
          workerPath: new URL('worker.min.js', ocrPath).href,
          corePath: new URL('tesseract-core-lstm.js', ocrPath).href,
          langPath: ocrPath.href, workerBlobURL: false, cacheMethod: 'none', errorHandler: () => {},
        });
        const timeout = new Promise((_, reject) => {
          timer = window.setTimeout(() => { timedOut = true; reject(new Error('OCR timed out')); }, 45_000);
        });
        let worker;
        try {
          worker = await Promise.race([ready, timeout]);
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          canvas.getContext('2d').drawImage(bitmap, 0, 0);
          const { data } = await Promise.race([worker.recognize(canvas), timeout]);
          if (ownerEpoch !== epoch) return;
          const text = data.text.trim();
          if (!text) { status('읽을 수 있는 글자를 찾지 못했어요. 아래 입력란에 직접 넣을 수 있어요.'); return; }
          ocrSource = key;
          $('record-ocr-label').textContent = label + '에서 읽은 글자';
          $('record-ocr-text').value = text.slice(0, 4500);
          $('record-ocr-preview').hidden = false;
          $('record-ocr-text').focus();
          status('읽은 글자를 확인하고 대조 입력란에 추가해 주세요.');
        } finally {
          window.clearTimeout(timer);
          if (worker) await worker.terminate();
          else if (timedOut) void ready.then(late => late.terminate()).catch(() => {});
        }
      } finally { bitmap.close(); }
    });
    remove.onclick = () => {
      ++revision;
      if (ocrSource === key) {
        ocrSource = null;
        $('record-ocr-preview').hidden = true;
        $('record-ocr-text').value = '';
      }
      delete draft.attachments[key];
      draft.receipt = null;
      renderEvidence();
      renderReceipt();
      input.focus();
    };
    input.onchange = async () => {
      const file = input.files[0];
      input.value = '';
      if (!file) return;
      if (!fileTypes[file.type] || file.size === 0 || file.size > maximumFileSize) {
        status('JPG·PNG·WebP·PDF 파일을 5MB 이하로 선택해 주세요.');
        return;
      }
      const ownerEpoch = epoch;
      const fileMarker = {};
      ++revision;
      pendingFiles.add(fileMarker);
      input.disabled = true;
      setButtons();
      try {
        const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        if (ownerEpoch !== epoch) return;
        const sha256 = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
        draft.attachments[key] = { file, sha256 };
        draft.receipt = null;
        renderEvidence();
        renderReceipt();
        status(label + ' 첨부를 준비했어요. 서버에는 파일 자체가 전송되지 않아요.');
      } catch {
        if (ownerEpoch === epoch) status('파일을 읽지 못했어요. 다시 선택해 주세요.');
      } finally {
        pendingFiles.delete(fileMarker);
        input.disabled = false;
        setButtons();
      }
    };
    controls.append(input, name);
    const actions = element('div');
    actions.append(scan, remove);
    row.append(caption, controls, actions);
    $('record-evidence').append(row);
    fileInputs.set(key, { input, name, remove, scan });
  }

  $('record-ocr-use').onclick = () => {
    const text = $('record-ocr-text').value.trim();
    if (!ocrSource || !text) return;
    const input = $('record-' + ocrSource);
    const joined = [input.value.trim(), text].filter(Boolean).join('\n');
    if (joined.length > input.maxLength) {
      status('입력란 글자 수를 넘었어요. 읽은 글자를 줄인 뒤 추가해 주세요.');
      return;
    }
    ++revision;
    input.value = joined;
    $('record-ocr-text').value = '';
    $('record-ocr-preview').hidden = true;
    $('record-findings').hidden = true;
    input.focus();
    status('이미지의 글자를 대조 입력란에 추가했어요.');
    ocrSource = null;
  };

  form.onsubmit = event => { event.preventDefault(); showComparison(); };
  form.oninput = event => {
    ++revision;
    if (fieldNames.some(name => event.target.id === 'record-' + name)) {
      $('record-findings').hidden = true;
      compareMessage.hidden = true;
    }
  };
  $('record-sample').onclick = () => {
    if (Object.values(formValues()).some(Boolean) || Object.keys(draft.attachments).length || draft.events.length) {
      if (!window.confirm('지금 작업 대신 가상 예시를 열까요? 이미 기기에 저장한 버전은 다시 저장하기 전까지 남아요.')) return;
    }
    ++epoch;
    draft = blankRecord();
    draft.example = true;
    draft.fields = {
      listing: '공연: 온도 페스티벌\n회차: 12월 19일 19:00\n좌석: A구역 5열 12번\n양도가: 80,000원',
      dm: '양도가: 8만 원\n전달 기한: 12월 18일 20:00\n아래 예매 링크에서 인증번호를 입력해 주세요.',
      booking: '공연명: 온도 페스티벌\n공연일시: 12월 20일 오후 7시\n좌석: A구역 5열 12번',
      issuer: 'ticketlink', link: 'https://tickets.example.invalid/payment',
    };
    draft.events = [{ id: crypto.randomUUID(), at: '2026-12-18T19:22:00+09:00', note: '가상 예시 · 8만 원을 송금했어요.' }];
    status('가상 예시를 넣었어요. 자료 대조하기를 눌러 차이를 확인해 보세요.');
    renderDraft();
  };

  $('record-event-add').onclick = () => {
    const time = $('record-event-time').value;
    const note = $('record-event-note').value.trim();
    if (!time || !note) { status('기록할 일시와 내용을 모두 입력해 주세요.'); return; }
    if (draft.events.length >= 30) { status('거래 한 건에는 타임라인을 최대 30개까지 추가할 수 있어요.'); return; }
    ++revision;
    draft.events.push({ id: crypto.randomUUID(), at: time.length === 16 ? time + ':00+09:00' : time + '+09:00', note });
    $('record-event-time').value = $('record-event-note').value = '';
    renderEvents();
    status('타임라인에 추가했어요.');
  };

  $('record-save').onclick = () => withRecord(async () => {
    await draftStorage('save', storageKey(), draft);
    status('이 브라우저에 저장했어요. 공용 기기라면 내려받은 뒤 작업을 지워 주세요.');
  });
  $('record-login').onclick = () => withRecord(async () => {
    if (hasWork(draft.fields)) {
      try { await draftStorage('save', 'guest', draft); }
      catch { status('이 작업을 로그인 후 이어갈 수 없어요. 먼저 ZIP으로 내려받아 주세요.'); return; }
      window.sessionStorage.setItem(loginDraftKey, draft.recordId);
    } else {
      window.sessionStorage.removeItem(loginDraftKey);
    }
    window.ticketRecordLogin();
  }, false);
  $('record-reset').onclick = () => withRecord(async () => {
    if (!window.confirm('이 브라우저에 저장된 거래 자료를 지울까요? 먼저 내려받아 둘 수 있어요.')) return;
    await draftStorage('delete', storageKey());
    ++epoch;
    draft = blankRecord();
    $('record-event-time').value = $('record-event-note').value = '';
    renderDraft();
    status('이 브라우저 작업을 지웠어요.');
  }, false);

  $('record-receipt').onclick = () => withRecord(async () => {
    const { client, userId: ownerId } = window.ticketRecordSession() || {};
    if (!ownerId || !client) { status('서버에 접수하려면 아래 ‘이 작업을 이어서 구글 로그인’을 눌러 주세요.'); return; }
    if (draft.example) { status('가상 예시는 브라우저에서만 체험할 수 있어요.'); return; }
    const record = draft;
    const ownerEpoch = epoch;
    const manifest = Object.keys(record.attachments).sort()
      .map(category => ({ category, sha256: record.attachments[category].sha256 }));
    if (!manifest.length) { status('접수할 첨부파일을 먼저 추가해 주세요.'); return; }
    const fingerprint = JSON.stringify(manifest);
    let request = receiptSessions.get(record);
    if (request?.fingerprint !== fingerprint) {
      request = { fingerprint, id: crypto.randomUUID() };
      receiptSessions.set(record, request);
    }
    if (record.receipt) { status('현재 첨부파일은 이미 접수했어요.'); return; }
    const { data, error } = await client.rpc('register_trade_receipt', {
      p_record_id: record.recordId, p_receipt_id: request.id, p_manifest: manifest,
    });
    if (ownerEpoch !== epoch || draft !== record) return;
    if (error || !data?.received_at) {
      status('서버 접수를 완료하지 못했어요. 이 기기에 저장하거나 파일로 내려받을 수 있어요.');
      return;
    }
    record.receipt = data;
    renderReceipt();
    status('첨부 종류와 해시, 서버 접수 시각을 남겼어요. 이 브라우저 원본은 ‘이 기기에 저장’에서 보관할 수 있어요.');
  });
  async function showReceipts() {
    const { client, userId: ownerId } = window.ticketRecordSession() || {};
    if (!client || !ownerId) return;
    const ownerEpoch = epoch;
    const list = $('record-receipt-list');
    const { data, error } = await client.from('trade_receipts')
      .select('receipt_id, received_at, manifest').order('received_at', { ascending: false }).limit(100);
    if (ownerEpoch !== epoch) return;
    if (error) { status('서버 접수 내역을 불러오지 못했어요.'); return; }
    list.replaceChildren(...data.map(receipt => {
      const item = element('li');
      const remove = element('button', '삭제', 'text-btn small');
      remove.type = 'button';
      remove.setAttribute('aria-label', '서버 기록 삭제 ' + receipt.receipt_id);
      remove.onclick = () => withRecord(async () => {
        if (!window.confirm('이 서버 접수 기록을 지울까요? 다운로드한 실물 파일은 이 기기에 남아요.')) return;
        const { error: deleteError } = await client.from('trade_receipts').delete().eq('receipt_id', receipt.receipt_id);
        if (ownerEpoch !== epoch) return;
        if (deleteError) { status('접수 기록을 지우지 못했어요.'); return; }
        if (draft.receipt?.receipt_id === receipt.receipt_id) { draft.receipt = null; renderReceipt(); }
        receiptSessions.delete(draft);
        item.remove();
        try {
          const saved = await draftStorage('read', ownerId);
          if (saved?.receipt?.receipt_id === receipt.receipt_id) {
            saved.receipt = null;
            await draftStorage('save', ownerId, saved);
          }
        } catch {
          if (ownerEpoch === epoch) status('서버에서 지웠어요. 이 기기에 저장한 접수 정보는 지우지 못했어요.');
          return;
        }
        if (ownerEpoch !== epoch) return;
        status('서버 접수 기록을 지웠어요.');
      }, false);
      item.append(element('time', formatTime(receipt.received_at)), element('span', receipt.receipt_id + ' · 첨부 ' + receipt.manifest.length + '개'), remove);
      return item;
    }));
    list.hidden = false;
    status(data.length ? '서버에 저장된 내 기록이에요.' : '서버에 저장된 접수 기록이 없어요.');
  }
  $('record-list-receipts').onclick = () => withRecord(showReceipts, false);

  $('record-print').onclick = () => withRecord(async () => {
    const sheet = $('record-print-sheet');
    sheet.replaceChildren(readReport(draft));
    sheet.hidden = false;
    window.addEventListener('afterprint', () => { sheet.hidden = true; sheet.replaceChildren(); }, { once: true });
    window.print();
  });
  $('record-download').onclick = () => withRecord(async () => {
    if (!window.JSZip) { status('ZIP 기능을 불러오지 못했어요. PDF 저장을 이용해 주세요.'); return; }
    const report = readReport(draft);
    const zip = new window.JSZip();
    zip.file('거래기록.html', '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>티켓체크 거래 기록</title><style>body{font:16px/1.6 sans-serif;margin:24px;word-break:keep-all;overflow-wrap:anywhere}small{display:block}</style>' + report.outerHTML);
    const manifest = [];
    for (const [key, attachment] of Object.entries(draft.attachments)) {
      const fileName = key + '.' + fileTypes[attachment.file.type];
      zip.file('첨부/' + fileName, await attachment.file.arrayBuffer());
      manifest.push({ category: key, file: fileName, sha256: attachment.sha256 });
    }
    zip.file('접수내역.json', JSON.stringify({ recordId: draft.recordId, receipt: draft.receipt, attachments: manifest }, null, 2));
    useReportDownload(await zip.generateAsync({ type: 'blob' }), '티켓체크-거래기록.zip');
    status('거래 기록과 첨부파일을 ZIP으로 내려받았어요.');
  });

  window.addEventListener('ticket-auth-changed', () => {
    const account = window.ticketRecordSession()?.userId;
    if (account === userId) return;
    const fromGuest = !userId && account;
    const currentFields = formValues();
    const pendingLogin = Boolean(fromGuest && window.sessionStorage.getItem(loginDraftKey));
    userId = account;
    $('record-receipt-list').replaceChildren();
    $('record-receipt-list').hidden = true;
    if (fromGuest && hasWork(currentFields)) {
      ++epoch;
      window.sessionStorage.removeItem(loginDraftKey);
      draft.fields = currentFields;
      renderDraft();
      return;
    }
    ++epoch;
    draft = blankRecord();
    $('record-event-time').value = $('record-event-note').value = '';
    status('');
    renderDraft();
    if (localLoaded || pendingLogin || window.sessionStorage.getItem('ticket-login-view') === 'records') {
      localLoaded = true;
      void recoverDraft(pendingLogin);
    }
  });
  for (const id of ['start-records', 'tools-records']) {
    $(id).addEventListener('click', () => {
      if (!localLoaded) {
        localLoaded = true;
        void recoverDraft();
      }
    });
  }
  if (!$('records').hidden) {
    localLoaded = true;
    void recoverDraft(Boolean(userId && window.sessionStorage.getItem(loginDraftKey)));
  }
  renderDraft();
  $('record-compare').disabled = false;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { compareTrade, inspectLinks };
} else if (document.getElementById('record-form')) {
  initTradeRecords(document, window, document.currentScript.src);
}
