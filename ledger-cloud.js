export async function startCloud(ui) {
  const response = await fetch('./ledger-cloud-config.json');
  if (!response.ok) return;
  const config = await response.json();
  if (!config?.projectId) return;

  const url = 'https://www.gstatic.com/firebasejs/11.10.0/';
  const [app, authApi, dbApi] = await Promise.all([
    import(url + 'firebase-app.js'), import(url + 'firebase-auth.js'), import(url + 'firebase-firestore.js')
  ]);
  const firebase = app.initializeApp(config);
  const auth = authApi.getAuth(firebase);
  const db = dbApi.getFirestore(firebase);
  const provider = new authApi.GoogleAuthProvider();
  const doc = id => dbApi.doc(db, 'ledgers', id);
  const sharedDoc = id => dbApi.doc(db, 'sharedLedgers', id);
  const memberDoc = (id,email) => dbApi.doc(db, 'sharedLedgers', id, 'members', email);
  const cacheKey = id => 'stall-ledger-cloud-' + id;
  const encode = days => JSON.stringify({format:'stall-ledger',version:1,days});
  let user = null;
  let shared = null;
  let switching = false;
  let revision = 0;
  let pending = null;
  let task = null;
  let loadToken = 0;
  let loginAttempt = 0;
  let loginInProgress = false;

  const historyKey = id => cacheKey(id) + '-login-history';
  function loginHistory(account) {
    if (!account) return [];
    try {
      const history = JSON.parse(localStorage.getItem(historyKey(account.uid)) || '[]');
      return Array.isArray(history) ? history.filter(time => Number.isFinite(time) && Number.isFinite(+new Date(time))).slice(0,10) : [];
    } catch { return []; }
  }
  function showIdentity(account,history=loginHistory(account)) {
    const identity = account ? (account.displayName || account.email || 'Google 帳號') : '';
    ui.identity?.(identity,history);
  }
  function recordLogin(account) {
    const history = [Date.now(),...loginHistory(account)].slice(0,10);
    try { localStorage.setItem(historyKey(account.uid),JSON.stringify(history)); } catch {}
    if (auth.currentUser?.uid === account.uid) showIdentity(account,history);
  }

  function cache() {
    try { localStorage.setItem(ledgerCacheKey(user,shared?.id), JSON.stringify({revision,pending})); return true; }
    catch { return false; }
  }
  const ledgerCacheKey = (account,id) => cacheKey(account.uid) + (id ? '-shared-' + id : '');
  const selectedBookKey = account => cacheKey(account.uid) + '-selected-book';
  function flush() {
    if (!user || !pending || task) return task;
    const id = user.uid;
    const book = shared;
    task = (async () => {
      try {
        while (pending) {
          const backup = pending;
          if (new TextEncoder().encode(backup).length > 750000) throw new Error('cloud-full');
          const current = revision;
          await dbApi.runTransaction(db, async transaction => {
            const ref = book ? sharedDoc(book.id) : doc(id);
            const remote = await transaction.get(ref);
            if ((remote.data()?.revision ?? 0) !== current) throw new Error('cloud-conflict');
            transaction.set(ref, book
              ? {revision:current+1,backup,name:book.name,lastEditorUid:id}
              : {revision:current+1,backup});
          });
          revision = current+1;
          if (pending === backup) pending = null;
          cache();
        }
        ui.status(book ? '已同步共享帳本。' : '已同步雲端帳本。');
      } catch (error) {
        ui.status(error.message === 'cloud-conflict'
          ? '另一台裝置已有較新的變更。本機修改已保留，請先下載備份。'
          : error.code === 'permission-denied' && book
            ? '共享帳本拒絕更新。請確認店主授予編輯權限。未同步內容仍留在裝置上。'
            : error.message === 'cloud-full' ? '帳本超過雲端同步容量，請下載完整備份。' : '雲端同步失敗。請確認網路，再按「同步帳本」。');
      }
    })().finally(() => { task = null; });
    return task;
  }

  function accountRequired() {
    const account=auth.currentUser;
    if (!account) throw new Error('請先使用 Google 登入。');
    return account;
  }
  async function switchBook(id) {
    const account=accountRequired();
    if (switching || !user) throw new Error('帳本載入中，請稍後再試。');
    if (ui.hasDraft()) throw new Error('請先處理待確認帳目，再切換帳本。');
    switching=true;
    try {
      await flush();
      if (pending) throw new Error('目前帳本還有未同步的修改。請先同步，或下載備份後登出。');
      await loadAccount(account,id,true);
      try {
        if(id) sessionStorage.setItem(selectedBookKey(account),id);
        else sessionStorage.removeItem(selectedBookKey(account));
      } catch {}
    } finally { switching=false; }
  }
  function sharedLink(id) {
    const link=new URL('./',location.href);
    link.searchParams.set('book',id);
    return link.href;
  }
  ui.sharedSetup?.({
    personal:()=>switchBook(null),
    open:raw=>{
      let id=raw.trim();
      try {
        const link=new URL(id);
        id=link.searchParams.get('book') || '';
      } catch {}
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('請貼上店主提供的共享帳本連結。');
      return switchBook(id);
    },
    async own(name) {
      const account=accountRequired();
      if (ui.hasDraft()) throw new Error('請先處理待確認帳目，再開啟共享帳本。');
      const ref=sharedDoc(account.uid);
      const existing=await dbApi.getDocFromServer(ref);
      if (!existing.exists()) {
        if (!name) throw new Error('請輸入共享帳本名稱。');
        await dbApi.runTransaction(db,async transaction=>{
          const snap=await transaction.get(ref);
          if (!snap.exists()) transaction.set(ref,{name,revision:1,backup:encode({}),lastEditorUid:account.uid});
        });
      }
      await switchBook(account.uid);
    },
    async members(){
      const account=accountRequired();
      if (shared?.id !== account.uid) return [];
      const ref=dbApi.collection(db,'sharedLedgers',account.uid,'members');
      return (await dbApi.getDocsFromServer(ref)).docs.map(item=>({email:item.id,role:item.data().role}));
    },
    async permission(email,role){
      const account=accountRequired();
      if (shared?.id !== account.uid) throw new Error('請先開啟自己建立的共享帳本。');
      const ref=memberDoc(account.uid,email);
      if (role) await dbApi.setDoc(ref,{role}); else await dbApi.deleteDoc(ref);
    },
  });

  ui.setup({
    login: async () => {
      if (ui.hasDraft()) { ui.status('請先處理待確認帳目再登入。'); return; }
      if (loginInProgress) return;
      loginInProgress = true;
      const attempt = ++loginAttempt;
      ui.status('正在開啟 Google 登入視窗…');
      const timeout = setTimeout(() => {
        if (loginAttempt !== attempt || auth.currentUser) return;
        loginInProgress = false;
        ui.status('尚未收到 Google 回應。請用 Chrome 或 Safari 直接開啟網站，允許彈出視窗後再試。');
      }, 12000);
      try {
        const result = await authApi.signInWithPopup(auth, provider);
        recordLogin(result.user);
      }
      catch (error) {
        if (loginAttempt !== attempt || auth.currentUser) return;
        const messages = {
          'auth/popup-blocked': '瀏覽器擋住了 Google 登入視窗。請允許本站的彈出視窗，或用 Chrome 或 Safari 直接開啟本站。',
          'auth/popup-closed-by-user': '登入視窗已關閉。請重新點「使用 Google 登入」。',
          'auth/unauthorized-domain': '這個網址尚未獲 Firebase 授權。請從正式的收攤對帳網址開啟。',
          'auth/operation-not-allowed': 'Firebase 尚未啟用 Google 登入。',
          'auth/web-storage-unsupported': '瀏覽器限制登入所需的儲存功能。請用 Chrome 或 Safari 的一般分頁開啟本站。',
          'auth/network-request-failed': '無法連到 Google 登入服務，請確認網路後重試。'
        };
        ui.status(messages[error.code] || 'Google 登入未完成。錯誤代碼：' + (error.code || 'unknown'));
      } finally {
        clearTimeout(timeout);
        if (loginAttempt === attempt) loginInProgress = false;
      }
    },
    logout: async () => {
      if (switching) { ui.status('帳本載入中，請稍後再登出。'); return; }
      if (ui.hasDraft()) { ui.status('請先處理待確認帳目再登出。'); return; }
      await flush();
      if (pending && !cache()) {
        ui.status('尚有未同步紀錄，請先下載完整備份再關閉網頁。'); return;
      }
      await authApi.signOut(auth);
    },
    sync: async () => {
      if (switching) return;
      if (pending) { await flush(); return; }
      if (!user) { await loadAccount(auth.currentUser); return; }
      try { await switchBook(shared?.id ?? null); }
      catch (error) { ui.status(error.code ? '帳本同步失敗，請確認網路及讀取權限。' : error.message); }
    },
    importLocal: () => {
      if (!user) return;
      const preview = ui.previewImport();
      if (!preview.added) { ui.status('沒有可匯入的新日期。重複日期保留雲端帳目。'); return; }
      if (confirm('匯入 '+preview.added+' 天的本機帳目？'+
          (preview.skipped ? '將略過 '+preview.skipped+' 天重複日期。' : ''))) {
        try { ui.importDays(preview.merged); }
        catch { ui.status('本機空間不足，無法匯入。'); }
      }
    }
  });

  async function loadAccount(account,bookId=null,reportError=false) {
    const token = ++loadToken;
    if (!account) {
      user = null;
      pending = null;
      shared = null;
      ui.local();
      return;
    }
    if (user && pending) return;
    let saved;
    try { saved = JSON.parse(localStorage.getItem(ledgerCacheKey(account,bookId)) || 'null'); } catch {}
    ui.status('正在載入雲端帳本。');
    try {
      let book=null;
      if (bookId) {
        const role=bookId===account.uid?'owner':account.emailVerified && account.email
          ? (await dbApi.getDocFromServer(memberDoc(bookId,account.email))).data()?.role : null;
        if (!['owner','editor','viewer'].includes(role)) throw new Error('尚無權限。請店主以你登入的 Google 電子郵件授權。');
        book={id:bookId,role,link:sharedLink(bookId)};
      }
      const snapshot = await dbApi.getDocFromServer(book ? sharedDoc(book.id) : doc(account.uid));
      if (token !== loadToken) return;
      const remote = snapshot.data();
      if (ui.hasDraft()) throw new Error('請先處理待確認帳目，再載入帳本。');
      if (book && !remote) throw new Error('找不到這本共享帳本。');
      if (book) book.name=remote.name;
      pending = book?.role==='viewer' ? null : (saved?.pending ?? null);
      revision = pending ? saved.revision : (remote?.revision ?? 0);
      const backup = pending || remote?.backup || encode({});
      const days = ui.decode(backup);
      user = account;
      shared = book;
      ui.account(days, updated => {
        if (shared?.role==='viewer' || switching) throw new Error('read-only');
        const previous = pending;
        pending = encode(updated);
        if (!cache()) { pending = previous; throw new Error('local-cache'); }
        void flush();
      },account,book);
      if (pending) void flush();
      else ui.status(book ? '已開啟共享帳本。' : '已登入，雲端帳本已載入。');
    } catch (error) {
      if (reportError) throw error;
      if (token === loadToken) ui.status(error.code === 'permission-denied'
        ? 'Google 已登入，但 Firestore 拒絕讀取帳本。請回報此畫面。'
        : 'Google 已登入，但雲端帳本載入失敗。請確認連線，再按「同步帳本」。');
    }
  }
  authApi.onAuthStateChanged(auth, account => {
    ui.authenticated(Boolean(account));
    showIdentity(account);
    let selected=null;
    try { if(account) selected=sessionStorage.getItem(selectedBookKey(account)); } catch {}
    if(selected && /^[A-Za-z0-9_-]{1,128}$/.test(selected)){
      void loadAccount(account,selected,true).catch(async()=>{
        if(auth.currentUser?.uid!==account.uid) return;
        await loadAccount(account);
        ui.status('目前無法開啟上次的共享帳本，請確認網路與員工權限。');
      });
    } else void loadAccount(account);
  });
}
