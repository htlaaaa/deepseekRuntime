// Chat state belongs to the signed-in user and is discarded on account changes.
function resetWorkspace() {
  App.data = { models: [], skills: [], mcp: [], credentials: [], sessions: [], apiKeys: [], profiles: [] };
  App.chat = { sessionId: null, messages: [], streaming: false, modelId: null, skills: [], mcp: [], drafts: new Map() };
  App.testing = {};
  App.modelForm = App.editingModelId = App.profileEdit = null;
  App.page = 'chat';
  App.search = '';
  App.navigation = null;
  App.createdKey = App.storage = null;
  App.users = [];
  App.ready = false;
  document.getElementById('modalRoot').replaceChildren();
}

const byId = id => document.getElementById(id);
const resources = { skills:'skills', mcp:'mcp-servers', credentials:'credentials', apiKeys:'api-keys', profiles:'agent-profiles' };
const extras = { models:['credentials'], api:['apiKeys'], skills:['skills'], mcp:['mcp'], assistants:['profiles','skills','mcp'] };
async function loadResources(keys) {
  const target = App.data;
  await Promise.all(keys.map(async key => {
    const result = await api('GET', '/v1/' + (resources[key] || key));
    target[key] = result.items;
  }));
}

async function loadAll() {
  const chat = App.chat;
  await loadResources(['models','sessions', ...(extras[App.page] || [])]);
  if (chat !== App.chat) return;
  App.ready = true;
  if (!chat.sessionId && !App.data.models.some(m => m.id === chat.modelId)) {
    chat.modelId = App.data.models[0]?.id || null;
    chat.profile = null;
  }
  renderShell();
}

function busy() {
  if (!App.chat.streaming && !App.chat.opening) return false;
  toast('请等待当前操作结束，或先停止回复');
  return true;
}

App.go = async function(page) {
  if (busy()) return;
  const ticket = App.navigation = Symbol();
  try {
    await loadResources(extras[page] || []);
    if (ticket !== App.navigation || App.chat.streaming || App.chat.opening) return;
    App.page = page;
    renderShell();
    renderPage();
    byId('main').scrollTop = 0;
  } catch (error) { fail(error); }
};

function renderShell() {
  const nav = byId('nav');
  if (!nav) return;
  const button = (key,label) => `<button class="nav-item ${App.page === key ? 'active':''}" onclick="App.go('${key}')">${label}</button>`;
  nav.innerHTML = `<button class="btn primary new" onclick="App.fresh()">＋　新对话</button>
    ${button('chat','对话')}${button('assistants','我的助手')}${button('tools','工具中心')}
    <button class="nav-item mobile-history" onclick="App.showHistory()">历史</button>
    <div class="history"><input type="search" aria-label="搜索对话" placeholder="搜索对话" value="${esc(App.search)}" oninput="App.search=this.value; renderHistory()">
    <div id="sessionList"></div></div>
    ${button('settings','设置')}`;
  renderHistory();
}

App.showHistory = () => {
  byId('modalRoot').innerHTML = '<div class="tool-overlay"><section class="modal"><div class="row"><h2>历史对话</h2><button class="btn" onclick="App.closeModal()">关闭</button></div><input type="search" placeholder="搜索对话" oninput="App.search=this.value; renderHistory()"><div id="mobileList"></div></section></div>';
  App.search = '';
  document.querySelector('.history input').value = '';
  renderHistory();
};
function renderHistory() {
  if (!byId('sessionList')) return;
  const query = App.search.trim().toLowerCase();
  const html = App.data.sessions.filter(s => (s.title || s.id).toLowerCase().includes(query)).map(s =>
    `<button class="session-item ${s.id === App.chat.sessionId ? 'active':''}" data-id="${esc(s.id)}" onclick="App.closeModal();App.openSession(this.dataset.id)">
    <span>${esc(s.title || '未命名对话')}</span><small>${esc(fmtTime(s.updated_at))}</small></button>`
  ).join('') || `<p class="muted small">${query ? '没有匹配的对话':'暂无历史对话'}</p>`;
  byId('sessionList').innerHTML = html;
  if (byId('mobileList')) byId('mobileList').innerHTML = html;
}

function cards(title, items) {
  return `<h1>${title}</h1><div class="choices">${items.map(([key,label,hint]) =>
    `<button class="card" onclick="App.go('${key}')"><h2>${label}　›</h2><span class="muted">${hint}</span></button>`).join('')}</div>`;
}
function renderSettings() {
  return cards('设置', [['models','模型设置','添加、测试或更换模型服务商'],['users','用户与数据','切换账号、管理成员和备份'],['api','开发者中心','管理平台 API Key，获取接入示例']]);
}
function renderTools() {
  return cards('工具中心', [['skills','技能','上传技能包，让助手按指定流程工作'],['mcp','外部工具','连接 MCP 服务，选择允许使用的工具']]);
}

function modelOptions(id) {
  return App.data.models.map(m => option(m.id, m.name === m.model ? m.name : m.name+' · '+m.model, m.id === id)).join('');
}
function toolChoices(source) {
  return [['skills','技能'],['mcp','外部工具']].map(([key,label]) =>
    `<p>${label}</p>` + (App.data[key].map(item =>
      `<label class="check"><input type="checkbox" name="${key}" value="${esc(item.id)}" ${source[key].includes(item.id)?'checked':''}> ${esc(item.name)}</label>`
    ).join('') || '<span class="muted">尚未添加</span>')).join('');
}
function toolSelection(form) {
  const data = new FormData(form);
  return { skills:data.getAll('skills'), mcp:data.getAll('mcp') };
}
function renderAssistants() {
  if (!App.data.models.length) return onboarding();
  const list = App.data.profiles.filter(p => !p.name.startsWith('__chat__'));
  const p = list.find(item => item.id === App.profileEdit);
  const cfg = p?.config || {};
  return `<h1>我的助手</h1><p class="sub">保存常用指令和工具。每次使用都会开启一段新对话。</p>
    <div class="split"><form class="card" onsubmit="event.preventDefault(); App.saveAssistant(this)" data-id="${esc(p?.id)}">
    <h2>${p?'编辑':'创建'}助手</h2>
    <label class="field"><span>名称</span><input name="label" required maxlength="80" placeholder="如 Java 代码审查" value="${esc(p?.name)}"></label>
    <label class="field"><span>工作指令</span><textarea rows="5" name="prompt" placeholder="先列出影响正确性的问题，再给出修改建议。">${esc(cfg.system_prompt)}</textarea></label>
    <label class="field"><span>模型</span><select name="model">${modelOptions(cfg.model_ref || App.chat.modelId)}</select></label>
    <details><summary>选择技能和工具</summary>${toolChoices({skills:cfg.skill_refs || [],mcp:cfg.mcp_refs || []})}</details>
    <button class="btn primary">保存并开始对话</button>
    ${p?'<button type="button" class="btn" onclick="App.profileEdit=null;renderPage()">取消</button>':''}</form>
    <div class="card"><h2>已保存</h2>${list.map(item => `<div class="row profile" data-id="${esc(item.id)}">
      <b>${esc(item.name)}</b><button class="btn" onclick="App.useAssistant(this.parentNode.dataset.id)">使用</button>
      <button class="btn" onclick="App.profileEdit=this.parentNode.dataset.id;renderPage()">编辑</button>
      <button class="btn ghost" onclick="App.removeAssistant(this.parentNode.dataset.id)">删除</button></div>`).join('') || '<p class="muted">创建后可在这里重复使用。</p>'}</div></div>`;
}
App.removeAssistant = async id => {
  if (!confirm('删除这个助手？')) return;
  try {
    await api('DELETE','/v1/agent-profiles/'+id);
    App.profileEdit = null;
    await App.go('assistants');
  } catch (error) { fail(error); }
};
App.saveAssistant = async form => {
  const id = form.dataset.id;
  const {skills,mcp} = toolSelection(form);
  const name = form.elements.label.value.trim();
  if (!name || name.startsWith('__chat__')) return toast('请换一个助手名称','err');
  const submit = form.querySelector('button');
  submit.disabled = true;
  try {
    const profile = await api(id?'PUT':'POST','/v1/agent-profiles'+(id?'/'+id:''), {
      name, config:{system_prompt:form.elements.prompt.value,model_ref:form.elements.model.value,skill_refs:skills,mcp_refs:mcp}
    });
    if (!form.isConnected) return;
    App.profileEdit = null;
    App.data.profiles = [profile,...App.data.profiles.filter(p => p.id !== profile.id)];
    App.useAssistant(profile.id);
  } catch (error) { fail(error); } finally { submit.disabled = false; }
};
App.useAssistant = id => {
  const p = App.data.profiles.find(item => item.id === id);
  if (!p || !App.data.models.some(m => m.id === p.config.model_ref)) return toast('请编辑助手，重新选择模型','err');
  App.fresh(p.config.model_ref,p);
};

function onboarding() {
  return `<section class="welcome"><h1>连接第一个模型</h1>
    <p class="sub">选择服务商，填入它提供的 API Key，就可以开始对话。</p>
    <button class="btn primary" onclick="App.go('models')">设置模型</button>
    <p class="muted small">使用本机 Ollama 时，无需填写密钥。</p></section>`;
}

App.fresh = function(modelId, profile=null) {
  if (busy()) return;
  const c = App.chat;
  Object.assign(c,{sessionId:null, messages:[], profile, readOnly:false, modelId:modelId || c.modelId || App.data.models[0]?.id,
    skills:profile?.config.skill_refs || [], mcp:profile?.config.mcp_refs || [], contextLabel:null});
  if (!App.data.models.some(m=>m.id===c.modelId)) c.modelId = App.data.models[0]?.id;
  App.go('chat');
};

function renderChat() {
  if (!App.ready) return '<p class="muted">正在加载对话…</p>';
  const c = App.chat;
  if (!App.data.models.length && !c.sessionId) return onboarding();
  const locked = c.sessionId || c.profile;
  const model = App.data.models.find(m=>m.id===c.modelId);
  return `<section class="conversation"><header class="row">
    ${locked ? `<strong>${esc(c.contextLabel || [c.profile?.name,model?.name].filter(Boolean).join(' · '))}</strong>
    <button class="btn" onclick="App.fresh()">更换模型或工具并新建对话</button>` :
    `<select aria-label="当前模型" onchange="App.chat.modelId=this.value">${modelOptions(c.modelId)}</select>
    <button class="btn ghost" onclick="App.go('models')">模型设置</button>`}
    <span id="chatActions"></span></header>
    <div class="thread" id="thread" aria-live="polite">${renderMessages()}</div>
    <${c.readOnly?'fieldset disabled':'div'} class="composer"><textarea rows="3" id="composerInput" placeholder="输入消息，Enter 发送，Shift + Enter 换行" oninput="App.chat.drafts.set(App.chat.sessionId,this.value)" onkeydown="App.composerKey(event)">${esc(c.drafts.get(c.sessionId))}</textarea>
    <div class="row"><button class="btn ghost" onclick="App.chooseTools()">技能与工具 · ${c.skills.length+c.mcp.length}</button>
    <button class="btn primary" id="sendBtn" onclick="App.send()">发送 ↑</button></div></${c.readOnly?'fieldset':'div'}></section>`;
}
App.chooseTools = async () => {
  if (busy()) return;
  const c = App.chat;
  const locked = c.sessionId || c.profile;
  const ticket = App.navigation;
  try {
    await loadResources(['skills','mcp']);
    if (ticket !== App.navigation || c !== App.chat || App.page !== 'chat' || c.streaming) return;
    byId('modalRoot').innerHTML = `<div class="tool-overlay"><form class="modal" onsubmit="event.preventDefault();App.applyTools(this)">
      <h3>技能与工具</h3>${locked?'当前配置已绑定，开启新对话后可以更改。':'仅勾选本次对话需要的能力。'}
      <fieldset ${locked?'disabled':''}>${toolChoices(c)}</fieldset>
      <div class="row">${locked?'':'<button class="btn primary">应用选择</button>'}
      <button type="button" class="btn" onclick="App.closeModal()">关闭</button>
      <button type="button" class="btn ghost" onclick="App.closeModal();App.go('tools')">工具中心</button></div></form></div>`;
  } catch(error) { fail(error); }
};
App.applyTools = form => {
  Object.assign(App.chat,toolSelection(form));
  App.closeModal();
  renderPage();
};

async function loadSessions() {
  await loadResources(['sessions']);
  renderHistory();
}

// Old conversations must stay readable after the referenced profile is removed.
async function sessionConfig(session) {
  try {
    const agent = await api('GET','/v1/agents/'+session.agent_instance_id);
    return await api('GET','/v1/agent-profiles/'+session.agent_profile_id+'/versions/'+agent.profile_version);
  } catch (error) {
    if (error.status !== 404) throw error;
    toast('原助手已移除，当前仅显示历史消息');
    return null;
  }
}

App.openSession = async id => {
  if (busy()) return;
  const c = App.chat;
  const s = App.data.sessions.find(item => item.id === id);
  if (!s) return;
  c.opening = true;
  try {
    const [history,version] = await Promise.all([
      api('GET','/v1/sessions/'+id+'/messages'),
      sessionConfig(s)
    ]);
    if (c !== App.chat) return;
    const cfg = version?.config || {};
    const model = App.data.models.find(m=>m.id===cfg.model_ref);
    Object.assign(c,{sessionId:id, profile:null, readOnly:!version, modelId:cfg.model_ref,
      skills:cfg.skill_refs || [],mcp:cfg.mcp_refs || [],
      contextLabel:[!version || version.name.startsWith('__chat__')?'':version.name,model?.name || '历史对话'].filter(Boolean).join(' · '),
      messages:(history.messages || []).filter(m=>['user','assistant','tool'].includes(m.role))});
    c.opening = false;
    App.go('chat');
  } catch(error) { fail(error); } finally { c.opening = false; }
};

App.composerKey = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    App.send();
  }
};

// Escape all model output before adding markup for fenced code blocks.
function formatReply(content) {
  return esc(content).split(/^```[^\n]*$/gm).map((part,index) => {
    if (index % 2 === 0) return part;
    return '<div class="snippet"><button class="btn" onclick="App.copyCode(this)">复制代码</button><pre><code>' +
      part.replace(/^\r?\n/,'') + '</code></pre></div>';
  }).join('');
}
App.copyCode = async button => {
  try {
    await navigator.clipboard.writeText(button.nextElementSibling.textContent);
    toast('已复制代码','ok');
  } catch {
    toast('浏览器未允许复制，请手动选择代码','err');
  }
};
