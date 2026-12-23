/* Quick Attach — свой проводник вложений для Obsidian Mobile (Android).
 * Читает файлы телефона напрямую через Capacitor Filesystem (Obsidian
 * держит доступ «ко всем файлам»), минуя системный выбор файлов. */
'use strict';
const { Plugin, Modal, Notice, PluginSettingTab, Setting, Platform, normalizePath } = require('obsidian');

const ROOT = '/storage/emulated/0';
const DEFAULTS = {
  recentRoots: ['Download', 'DCIM', 'Pictures', 'Movies', 'Documents', 'Music', 'Recordings'],
  recentDays: 60,
  recentLimit: 300,
  scanDepth: 4,
  pinned: ['Recordings/CR', 'Download', 'DCIM/Camera', 'Pictures/Screenshots'],
  sort: 'date',
  thumbs: true,
  hijackAttach: true,
};
const SKIP_DIRS = new Set(['Android', '.thumbnails', '.trash', '.Trash', 'cache', '.cache', 'node_modules', '.git']);
const KIND = {
  img: /\.(jpe?g|png|gif|webp|heic|heif|bmp|svg|avif)$/i,
  vid: /\.(mp4|mkv|webm|mov|3gp|avi)$/i,
  aud: /\.(mp3|m4a|ogg|opus|wav|flac|aac|amr)$/i,
  doc: /\.(pdf|docx?|xlsx?|pptx?|odt|ods|txt|md|csv|epub|djvu|zip|rar|7z)$/i,
};
const ICON = { img: '🖼', vid: '🎬', aud: '🎵', doc: '📄', other: '📦', dir: '📁' };
const kindOf = n => Object.keys(KIND).find(k => KIND[k].test(n)) || 'other';
const fsApi = () => window.Capacitor?.Plugins?.Filesystem;
const url = p => 'file://' + p;
const fmtSize = b => b < 1024 ? b + ' Б' : b < 1048576 ? (b / 1024).toFixed(0) + ' КБ' : (b / 1048576).toFixed(1) + ' МБ';
const fmtDate = t => {
  const d = new Date(t), now = new Date();
  const hm = d.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return 'сегодня ' + hm;
  if (d.toDateString() === new Date(now - 864e5).toDateString()) return 'вчера ' + hm;
  return d.toLocaleDateString('ru', { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
};

async function readdir(abs) {
  const r = await fsApi().readdir({ path: url(abs) });
  return r.files.filter(f => !f.name.startsWith('.')).map(f => ({
    name: f.name, path: abs + '/' + f.name, dir: f.type === 'directory',
    mtime: Number(f.mtime) || 0, size: Number(f.size) || 0,
  }));
}

class QuickAttachModal extends Modal {
  constructor(plugin, editor, sourcePath) {
    super(plugin.app);
    this.plugin = plugin; this.s = plugin.settings;
    this.editor = editor; this.sourcePath = sourcePath;
    this.tab = 'recent'; this.cwd = null; this.query = ''; this.filter = 'all';
    this.selected = new Map(); this.entries = [];
  }

  onOpen() {
    this.modalEl.addClass('qa-modal');
    this.titleEl.setText('Прикрепить файл');
    const c = this.contentEl; c.empty();
    const tabs = c.createDiv('qa-tabs');
    this.tabBtns = {};
    for (const [id, label] of [['recent', '🕘 Недавние'], ['folders', '📁 Папки']])
      this.tabBtns[id] = tabs.createEl('button', { text: label, cls: 'qa-tab' }, b => b.onclick = () => { this.tab = id; this.cwd = null; this.load(); });
    // Открываем камеру прямо из нажатия: без жеста пользователя WebView её не запустит.
    tabs.createEl('button', { text: '📷', cls: 'qa-camera', attr: { 'aria-label': 'Снять фото' } }).onclick = () => {
      this.plugin.takePhoto(this.editor, this.sourcePath); this.close();
    };
    const bar = c.createDiv('qa-bar');
    this.search = bar.createEl('input', { type: 'search', placeholder: 'Поиск по имени…', cls: 'qa-search' });
    this.search.oninput = () => { this.query = this.search.value.toLowerCase(); this.render(); };
    this.sortBtn = bar.createEl('button', { cls: 'qa-sort' });
    this.sortBtn.onclick = () => {
      const order = ['date', 'name', 'size']; this.s.sort = order[(order.indexOf(this.s.sort) + 1) % 3];
      this.plugin.saveSettings(); this.render();
    };
    const chips = c.createDiv('qa-chips'); this.chipEls = {};
    for (const [id, label] of [['all', 'Все'], ['img', 'Фото'], ['vid', 'Видео'], ['doc', 'Документы'], ['aud', 'Аудио']])
      this.chipEls[id] = chips.createEl('button', { text: label, cls: 'qa-chip' }, b => b.onclick = () => { this.filter = id; this.render(); });
    this.crumbs = c.createDiv('qa-crumbs');
    this.list = c.createDiv('qa-list');
    const foot = c.createDiv('qa-foot');
    foot.createEl('button', { text: 'Системный…', cls: 'qa-system' }).onclick = () => { this.close(); this.plugin.systemPicker(); };
    this.selInfo = foot.createSpan('qa-selinfo');
    this.attachBtn = foot.createEl('button', { cls: 'mod-cta qa-attach' });
    this.attachBtn.onclick = () => this.attach();
    this.updateFoot();
    this.load();
  }

  onClose() { this.contentEl.empty(); }

  async load() {
    for (const [id, b] of Object.entries(this.tabBtns)) b.toggleClass('is-active', id === this.tab);
    if (this.tab === 'recent') return this.loadRecent();
    this.list.empty(); this.list.createDiv({ cls: 'qa-empty', text: 'Загрузка…' });
    try {
      if (this.cwd) this.entries = await readdir(this.cwd);
      else this.entries = null; // экран закреплённых папок
    } catch (e) {
      this.entries = []; new Notice('Quick Attach: не удалось прочитать папку\n' + (e.message || e));
    }
    this.render();
  }

  // Кэш показываем сразу, свежий скан подменяет его, когда готов;
  // без кэша — файлы появляются по мере сканирования папок.
  async loadRecent() {
    const p = this.plugin, cached = p.recentCache;
    this.entries = cached ? cached.items : [];
    this.render(cached ? null : 'Ищу файлы…');
    const items = await p.scanRecent(cached ? null : part => {
      if (this.tab === 'recent') { this.entries = part; this.render('Ищу файлы…'); }
    });
    if (this.tab === 'recent') { this.entries = items; this.render(); }
  }

  sorted(arr) {
    const by = {
      date: (a, b) => b.mtime - a.mtime,
      name: (a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }),
      size: (a, b) => b.size - a.size,
    }[this.s.sort];
    return arr.slice().sort((a, b) => (b.dir - a.dir) || by(a, b));
  }

  render(busy) {
    const scroll = this.list.scrollTop;
    this.sortBtn.setText({ date: '⇅ Дата', name: '⇅ Имя', size: '⇅ Размер' }[this.s.sort]);
    for (const [id, b] of Object.entries(this.chipEls)) b.toggleClass('is-active', id === this.filter);
    this.renderCrumbs();
    this.list.empty();
    if (this.entries === null) return this.renderPinned();
    let items = this.entries.filter(e =>
      (!this.query || e.name.toLowerCase().includes(this.query)) &&
      (e.dir ? this.filter === 'all' || this.tab === 'folders' : this.filter === 'all' || kindOf(e.name) === this.filter));
    items = this.sorted(items);
    if (busy) this.list.createDiv({ cls: 'qa-busy', text: busy });
    else if (!items.length) this.list.createDiv({ cls: 'qa-empty', text: 'Ничего не найдено' });
    for (const e of items.slice(0, 500)) this.renderRow(e);
    this.list.scrollTop = scroll;
    this.updateFoot();
  }

  renderCrumbs() {
    this.crumbs.empty();
    if (this.tab !== 'folders') { this.crumbs.hide(); return; }
    this.crumbs.show();
    const go = p => () => { this.cwd = p; this.load(); };
    this.crumbs.createEl('button', { text: '★ Закреплённые', cls: 'qa-crumb' }).onclick = go(null);
    if (!this.cwd) return;
    this.crumbs.createEl('button', { text: 'Телефон', cls: 'qa-crumb' }).onclick = go(ROOT);
    let acc = ROOT;
    for (const part of this.cwd.slice(ROOT.length).split('/').filter(Boolean)) {
      acc += '/' + part; this.crumbs.createSpan({ text: '›' });
      this.crumbs.createEl('button', { text: part, cls: 'qa-crumb' }).onclick = go(acc);
    }
    const rel = this.cwd.slice(ROOT.length + 1);
    if (rel) {
      const pinned = this.s.pinned.includes(rel);
      const pin = this.crumbs.createEl('button', { text: pinned ? '📌 Открепить' : '📌 Закрепить', cls: 'qa-crumb qa-pin' });
      pin.onclick = () => this.togglePin(rel);
    }
  }

  renderPinned() {
    const open = rel => () => { this.cwd = rel ? ROOT + '/' + rel : ROOT; this.load(); };
    const row = this.list.createDiv('qa-row qa-dir');
    row.createSpan({ cls: 'qa-icon', text: '📱' });
    row.createDiv({ cls: 'qa-name', text: 'Вся память телефона' });
    row.onclick = open('');
    for (const rel of this.s.pinned) {
      const r = this.list.createDiv('qa-row qa-dir');
      r.createSpan({ cls: 'qa-icon', text: '📌' });
      const t = r.createDiv('qa-text');
      t.createDiv({ cls: 'qa-name', text: rel.split('/').pop() });
      t.createDiv({ cls: 'qa-meta', text: rel });
      r.onclick = open(rel);
      const x = r.createEl('button', { text: '✕', cls: 'qa-unpin', attr: { 'aria-label': 'Открепить' } });
      x.onclick = ev => { ev.stopPropagation(); this.togglePin(rel); };
    }
    this.list.createDiv({ cls: 'qa-hint', text: 'Открой любую папку и нажми «📌 Закрепить» вверху — она появится здесь.' });
    this.updateFoot();
  }

  async togglePin(rel) {
    const p = this.s.pinned, i = p.indexOf(rel);
    if (i >= 0) p.splice(i, 1); else p.push(rel);
    await this.plugin.saveSettings(); this.render();
  }

  renderRow(e) {
    const row = this.list.createDiv('qa-row' + (e.dir ? ' qa-dir' : ''));
    const k = e.dir ? 'dir' : kindOf(e.name);
    const ic = row.createDiv('qa-icon');
    if (k === 'img' && this.s.thumbs && !/\.(heic|heif)$/i.test(e.name))
      ic.createEl('img', { attr: { src: window.Capacitor.convertFileSrc(url(e.path)), loading: 'lazy', decoding: 'async' } });
    else ic.setText(ICON[k]);
    const t = row.createDiv('qa-text');
    t.createDiv({ cls: 'qa-name', text: e.name });
    const where = this.tab === 'recent' ? e.path.slice(ROOT.length + 1, -e.name.length - 1) + ' · ' : '';
    t.createDiv({ cls: 'qa-meta', text: where + fmtDate(e.mtime) + (e.dir ? '' : ' · ' + fmtSize(e.size)) });
    if (e.dir) { row.onclick = () => { this.cwd = e.path; this.search.value = this.query = ''; this.load(); }; return; }
    row.toggleClass('is-selected', this.selected.has(e.path));
    row.onclick = () => {
      if (this.selected.has(e.path)) this.selected.delete(e.path); else this.selected.set(e.path, e);
      row.toggleClass('is-selected', this.selected.has(e.path)); this.updateFoot();
    };
  }

  updateFoot() {
    const n = this.selected.size;
    const total = [...this.selected.values()].reduce((s, e) => s + e.size, 0);
    this.selInfo.setText(n ? fmtSize(total) : '');
    this.attachBtn.setText(n ? `Прикрепить (${n})` : 'Прикрепить');
    this.attachBtn.disabled = !n;
  }

  async attach() {
    const files = [...this.selected.values()];
    this.attachBtn.disabled = true; this.attachBtn.setText('Копирую…');
    const links = [];
    for (const f of files) {
      try {
        const tf = await this.plugin.importFile(f, this.sourcePath);
        links.push(this.plugin.embedLink(tf, this.sourcePath));
      } catch (e) { new Notice(`Не удалось скопировать ${f.name}: ${e.message || e}`); }
    }
    if (links.length) {
      if (this.editor) this.editor.replaceSelection(links.join('\n') + '\n');
      new Notice(`Прикреплено: ${links.length}`);
    }
    this.close();
  }
}

class QuickAttachSettings extends PluginSettingTab {
  constructor(plugin) { super(plugin.app, plugin); this.plugin = plugin; }
  display() {
    const s = this.plugin.settings, c = this.containerEl, save = () => this.plugin.saveSettings();
    c.empty();
    new Setting(c).setName('Папки для «Недавних»')
      .setDesc('По одной на строку, путь от корня памяти телефона. Сканируются вместе с подпапками.')
      .addTextArea(t => { t.setValue(s.recentRoots.join('\n')).onChange(v => { s.recentRoots = v.split('\n').map(x => x.trim()).filter(Boolean); save(); }); t.inputEl.rows = 7; });
    new Setting(c).setName('Закреплённые папки').setDesc('По одной на строку. Можно закреплять и прямо в проводнике.')
      .addTextArea(t => { t.setValue(s.pinned.join('\n')).onChange(v => { s.pinned = v.split('\n').map(x => x.trim()).filter(Boolean); save(); }); t.inputEl.rows = 5; });
    new Setting(c).setName('За сколько дней показывать недавние')
      .addText(t => t.setValue(String(s.recentDays)).onChange(v => { s.recentDays = Math.max(1, parseInt(v) || 60); save(); }));
    new Setting(c).setName('Сколько файлов показывать в «Недавних»')
      .addText(t => t.setValue(String(s.recentLimit)).onChange(v => { s.recentLimit = Math.max(20, parseInt(v) || 300); save(); }));
    new Setting(c).setName('Глубина подпапок при сканировании')
      .addSlider(sl => sl.setLimits(1, 8, 1).setValue(s.scanDepth).setDynamicTooltip().onChange(v => { s.scanDepth = v; save(); }));
    new Setting(c).setName('Миниатюры картинок')
      .addToggle(t => t.setValue(s.thumbs).onChange(v => { s.thumbs = v; save(); }));
    new Setting(c).setName('Заменить стандартную скрепку')
      .setDesc('Скрепка над клавиатурой и команда «Прикрепить» открывают этот проводник. Нужен перезапуск Obsidian.')
      .addToggle(t => t.setValue(s.hijackAttach).onChange(v => { s.hijackAttach = v; save(); }));
  }
}

module.exports = class QuickAttachPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    const open = () => {
      const view = this.app.workspace.activeEditor;
      if (!fsApi()) return new Notice('Quick Attach работает только в мобильном Obsidian.');
      new QuickAttachModal(this, view?.editor, view?.file?.path || '').open();
    };
    this.addCommand({ id: 'open', name: 'Прикрепить файл (проводник)', icon: 'paperclip', callback: open });
    this.addRibbonIcon('paperclip', 'Прикрепить файл', open);
    this.registerEvent(this.app.workspace.on('editor-menu', menu =>
      menu.addItem(i => i.setTitle('Прикрепить файл (проводник)').setIcon('paperclip').onClick(open))));
    this.addSettingTab(new QuickAttachSettings(this));
    this.openPicker = open;
    this.partListeners = new Set();
    if (fsApi() && this.settings.hijackAttach) this.app.workspace.onLayoutReady(() => this.hijack());
    // Заранее прогреваем «Недавние», чтобы окно открывалось мгновенно.
    if (fsApi()) this.app.workspace.onLayoutReady(() => {
      const t = window.setTimeout(() => this.scanRecent().catch(() => {}), 4000);
      this.register(() => window.clearTimeout(t));
    });
  }

  // Стандартная скрепка (editor:attach-file, в т.ч. над клавиатурой) → наш проводник.
  hijack() {
    const cmd = this.app.commands.commands['editor:attach-file'];
    if (!cmd || this.orig) return;
    this.orig = { editorCallback: cmd.editorCallback, checkCallback: cmd.checkCallback, callback: cmd.callback };
    delete cmd.callback;
    cmd.editorCallback = () => this.openPicker();
    cmd.checkCallback = checking => { if (!checking) this.openPicker(); return true; };
    this.register(() => Object.assign(cmd, this.orig));
    // Obsidian 1.16+: скрепка на панели не вызывает команду, а раскрывает своё
    // меню (файлы/камера/фото/скан). Оно остаётся доступно через «Системный…».
    const menu = this.app.mobileToolbar?.attachMenu;
    if (typeof menu?.show === 'function') {
      const show = menu.show;
      menu.show = () => this.openPicker();
      this.register(() => { menu.show = show; });
    }
  }

  systemPicker() {
    const ed = this.app.workspace.activeEditor;
    if (!this.orig) return this.app.commands.executeCommandById('editor:attach-file');
    if (this.orig.editorCallback && ed?.editor) this.orig.editorCallback(ed.editor, ed);
    else if (this.orig.checkCallback) this.orig.checkCallback(false);
    else this.orig.callback?.();
  }

  // Со знаком «!», как у штатной скрепки: в заметке сразу плеер/картинка, а не ссылка.
  embedLink(file, sourcePath) {
    return '!' + this.app.fileManager.generateMarkdownLink(file, sourcePath).replace(/^!/, '');
  }

  // Камера → снимок сразу в хранилище и в заметку на место курсора.
  takePhoto(editor, sourcePath) {
    const input = document.body.createEl('input', { type: 'file', attr: { accept: 'image/*', capture: 'environment' } });
    input.hide();
    input.addEventListener('change', () => {
      const photo = input.files[0]; input.remove();
      if (photo) this.insertPhoto(photo, editor, sourcePath).catch(e => new Notice('Не удалось вставить фото: ' + (e.message || e)));
    });
    input.addEventListener('cancel', () => input.remove());
    input.click();
  }

  async insertPhoto(photo, editor, sourcePath) {
    const ext = (/\.(\w+)$/.exec(photo.name) || [])[1] || 'jpg';
    const name = `Фото ${window.moment().format('YYYY-MM-DD HH-mm-ss')}.${ext}`;
    const dest = await this.app.fileManager.getAvailablePathForAttachment(name, sourcePath);
    const tf = await this.app.vault.createBinary(normalizePath(dest), await photo.arrayBuffer());
    if (editor) { editor.replaceSelection(this.embedLink(tf, sourcePath) + '\n'); editor.focus(); }
    else new Notice('Фото сохранено: ' + tf.path);
  }

  async saveSettings() { await this.saveData(this.settings); }

  // Один скан за раз: повторные вызовы ждут текущий.
  scanRecent(onPart) {
    if (onPart) this.partListeners.add(onPart);
    if (!this.scanning) this.scanning = this.doScan().finally(() => { this.scanning = null; this.partListeners.clear(); });
    return this.scanning;
  }

  async doScan() {
    const s = this.settings, since = Date.now() - s.recentDays * 864e5;
    const vault = this.app.vault.adapter.basePath || '';
    const out = [];
    const walk = async (abs, depth) => {
      if (abs === vault) return;
      let items; try { items = await readdir(abs); } catch { return; }
      const subs = [];
      for (const e of items) {
        if (e.dir) { if (depth < s.scanDepth && !SKIP_DIRS.has(e.name)) subs.push(walk(e.path, depth + 1)); }
        else if (e.mtime >= since) out.push(e);
      }
      await Promise.all(subs);
    };
    const finish = () => {
      const seen = new Set();
      return out.filter(e => !seen.has(e.path) && seen.add(e.path))
        .sort((a, b) => b.mtime - a.mtime).slice(0, s.recentLimit);
    };
    await Promise.all(s.recentRoots.map(r => walk(ROOT + '/' + r.replace(/^\/+|\/+$/g, ''), 1)
      .then(() => { if (this.partListeners.size) { const part = finish(); this.partListeners.forEach(f => f(part)); } })));
    const items = finish();
    this.recentCache = { items, at: Date.now() };
    return items;
  }

  async importFile(f, sourcePath) {
    let data;
    try {
      const r = await fetch(window.Capacitor.convertFileSrc(url(f.path)));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      data = await r.arrayBuffer();
    } catch {
      const r = await fsApi().readFile({ path: url(f.path) });
      const bin = atob(r.data); data = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
      data = data.buffer;
    }
    const dest = await this.app.fileManager.getAvailablePathForAttachment(f.name, sourcePath);
    return this.app.vault.createBinary(normalizePath(dest), data);
  }
};
