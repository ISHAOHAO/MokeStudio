export function initUpdates(boot, api, saveBeforeInstall) {
  const $ = id => document.getElementById(id);
  const dialog = $('updateDialog');
  const mode = $('updateMode');
  const action = $('updateAction');
  const entry = $('btnUpdates');
  const progress = $('updateProgress');
  const key = 'moke.updateMode.v1';
  let phase = 'idle';
  let release;
  let failure = '';

  $('updateVersion').textContent = 'v' + boot.version;
  mode.querySelector('[value="auto"]').disabled = !boot.canUpdate;
  try {
    const saved = localStorage.getItem(key);
    if (saved === 'check' || (saved === 'auto' && boot.canUpdate)) mode.value = saved;
  } catch { /* Stay offline if preferences cannot be read. */ }

  function render() {
    const version = release ? 'v' + release.version : '';
    const size = release?.size ? (release.size / 1048576).toFixed(1) + ' MB' : '';
    const automatic = mode.value === 'auto';
    const available = '发现新版本 ' + version;
    const ready = phase === 'ready';
    const installing = phase === 'installing';
    const downloading = phase === 'downloading';
    const [title, hint, label] = {
      idle: ['检查正式版更新', '从 GitHub 获取最新版本信息。', '检查更新'],
      checking: ['正在检查更新…', '正在连接 GitHub。', '检查中…'],
      current: ['已是最新版本', '当前没有更高版本的正式版。', '重新检查'],
      available: [available, 'Windows x64 便携版 · ' + size + '，下载后将校验 SHA-256。', '下载更新'],
      manual: [available, boot.canUpdate ? '暂无可校验的 Windows x64 更新包，请前往发布页查看。' :
        '当前运行环境仅支持检查更新，请前往发布页下载。', '重新检查'],
      downloading: ['正在下载 ' + version, '可以关闭此窗口，下载将在后台继续。', '下载中…'],
      ready: [version + ' 已就绪', '请先断开设备。安装前会保存当前会话，并在程序目录旁保留旧版备份。', '重启并更新'],
      installing: ['正在准备安装…', '正在保存会话并核对更新包，请稍候。', '安装中…'],
      error: ['检查更新失败', '', '重试']
    }[phase];
    $('updateStatus').textContent = title;
    $('updateHint').textContent = failure || hint;
    $('updateModeHint').textContent = {
      manual: '仅在手动检查或下载时连接 GitHub。不会上传文稿。',
      check: '启动时从 GitHub 检查新版本，在右下角提示。由你决定何时下载。',
      auto: '启动时自动检查并下载。断开设备后正常退出软件时安装，不会自动重启。'
    }[mode.value];
    progress.hidden = !downloading;
    action.textContent = label;
    action.disabled = installing || downloading || phase === 'checking';
    mode.disabled = installing;
    $('updateClose').disabled = installing;
    $('updateReleases').disabled = installing;
    entry.classList.toggle('available', Boolean(release) || Boolean(failure));
    entry.textContent = downloading ? '下载中 ' + progress.value + '%' : installing ? '正在安装…' :
      failure ? '更新未完成' : ready ? (automatic ? '退出时更新' : '重启并更新') :
      release ? '新版本 ' + version : phase === 'checking' ? '检查中…' : '检查更新';
  }

  function fail(error, next) {
    failure = String(error.message || error).replace(/^Error invoking remote method '[^']+':\s*(Error: )?/, '');
    if (/net::|fetch failed|timed out|aborted/i.test(failure)) failure = '无法连接 GitHub，请检查网络后重试。';
    phase = next;
    render();
  }

  async function check() {
    failure = '';
    release = null;
    phase = 'checking';
    render();
    try {
      release = await api.check();
      phase = !release ? 'current' : boot.canUpdate && release.size ? 'available' : 'manual';
      render();
      if (phase === 'available' && mode.value === 'auto') await download();
    } catch (err) { fail(err, 'error'); }
  }

  async function download() {
    failure = '';
    phase = 'downloading';
    progress.value = 0;
    render();
    try {
      await api.download();
      phase = 'ready';
      render();
    } catch (err) { fail(err, 'available'); }
  }

  async function install(restart) {
    if (phase !== 'ready') return;
    failure = '';
    phase = 'installing';
    render();
    if (!dialog.open) dialog.showModal();
    try {
      await saveBeforeInstall();
      await api.install(restart);
    } catch (err) {
      await api.cancelExit();
      fail(err, 'ready');
    }
  }

  function open() {
    if (!dialog.open) dialog.showModal();
    if (phase === 'idle' || phase === 'current') check();
  }

  entry.addEventListener('click', open);
  $('aboutUpdates').addEventListener('click', open);
  dialog.addEventListener('cancel', e => { if (phase === 'installing') e.preventDefault(); });
  $('updateClose').addEventListener('click', () => dialog.close());
  $('updateReleases').addEventListener('click', () => api.releases().catch(err => fail(err, phase)));
  action.addEventListener('click', () => {
    if (phase === 'available') download();
    else if (phase === 'ready') install(true);
    else check();
  });
  api.onProgress(percent => {
    progress.value = percent;
    entry.textContent = '下载中 ' + percent + '%';
  });
  api.onExit(() => phase === 'ready' ? install(false) : api.cancelExit());
  mode.addEventListener('change', () => {
    try { localStorage.setItem(key, mode.value); }
    catch { failure = '无法保存更新方式，本次设置仅在当前会话生效。'; }
    api.auto(mode.value === 'auto');
    render();
    if (phase === 'available' && mode.value === 'auto') download();
  });
  api.auto(mode.value === 'auto');
  if (boot.updateFailed) {
    fail('上次安装没有完成。请检查程序目录和写入权限，或从发布页手动更新。', 'error');
  } else if (mode.value !== 'manual') check();
  else render();
}
