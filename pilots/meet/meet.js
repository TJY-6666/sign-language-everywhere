(() => {
  if (!/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/.test(location.pathname)) return;
  const host = document.createElement('div');
  Object.assign(host.style,{position:'fixed',right:'14px',top:'74px',zIndex:'2147483646'});
  const ui = host.attachShadow({mode:'open'});
  ui.innerHTML = `<style>:host{font:14px/1.4 system-ui;color:white}button{background:#185c50;color:white;padding:7px 12px;border:0;border-radius:6px;cursor:pointer}section{background:#243132;border-radius:10px;padding:8px;width:246px}iframe{width:100%;height:238px;border:0}p{margin:5px}</style><button id="toggle">BIM 手势</button><section hidden><iframe title="BIM 关键词角色"></iframe><p role="status"></p><button id="pick">手动选择字幕</button></section>`;
  document.body.append(host);
  const get = s=>ui.querySelector(s);
  const frame=get('iframe'), box=get('section'), status=get('p');
  const url=chrome.runtime.getURL('avatar/index.html'), origin=new URL(url).origin;
  const motions=new Map();
  let ready=false, loading, timer, picked, picking=false, previousNode, previous=[], queue=[], busy=false, serial=0;
  function play(){
    if (!ready || busy || !queue.length || box.hidden) return;
    const key=queue.shift(); busy=true;
    status.textContent=key==='above'?'di atas · Above':'di bawah · Below';
    frame.contentWindow.postMessage({target:'companion.avatar',action:'load',clip:motions.get(key),serial:++serial},origin);
  }
  addEventListener('message',e=>{
    if(e.source!==frame.contentWindow || e.origin!==origin || e.data?.type!=='companion.avatar')return;
    if(e.data.ready) ready=true;
    if(e.data.ended===serial)busy=false;
    if(e.data.error){busy=false;status.textContent='角色显示失败：'+e.data.error;return}
    play();
  });
  function scan(){
    if(box.hidden || picking)return;
    const rows=document.querySelectorAll('.iTTPOb, .ygicle, [data-caption-text]');
    const regions=document.querySelectorAll('[role="region"][aria-label*="caption" i], [role="log"][aria-label*="caption" i], [aria-label="字幕"]');
    const node=picked?.isConnected?picked:Array.from(rows).findLast(n=>n.getClientRects().length) || Array.from(regions).findLast(n=>n.getClientRects().length);
    if(!node){previous=[];previousNode=null;if(!busy)status.textContent='等待 Meet 字幕，请开启 CC。';return}
    const words=Array.from(node.innerText.matchAll(/\bdi\s*(atas|bawah)\b/gi),m=>m[1].toLowerCase()==='atas'?'above':'below');
    if(node!==previousNode)previous=[];
    let i=0;while(i<words.length && words[i]===previous[i])i++;
    if(i<previous.length)queue=[];
    queue.push(...words.slice(i));previous=words;previousNode=node;
    if(!busy && !queue.length && !words.length)status.textContent='已读到字幕，等待 di atas 或 di bawah。';
    play();
  }
  function select(e){
    if(!picking || e.composedPath().includes(host))return;
    e.preventDefault();e.stopImmediatePropagation();picked=e.target;picking=false;previousNode=null;scan();
  }
  get('#pick').onclick=()=>{picking=!picking;status.textContent=picking?'请点击 Meet 正在显示的字幕文字。':'已取消选择。'};
  async function load(){
    const fetchJson=async p=>{const r=await fetch(chrome.runtime.getURL(p));if(!r.ok)throw Error('动作文件无法读取');return r.json()};
    const index=await fetchJson('library/index.json');
    for(const item of index.entries.filter(i=>['Above','Below'].includes(i.label)))motions.set(item.label.toLowerCase(),await fetchJson('library/clips/'+item.sha256+'.json'));
    frame.src=url;
  }
  get('#toggle').onclick=async()=>{
    box.hidden=!box.hidden;
    if(box.hidden){clearInterval(timer);document.removeEventListener('click',select,true);picking=false;queue=[];previous=[];previousNode=null;busy=false;serial++;frame.contentWindow.postMessage({target:'companion.avatar',action:'reset'},origin);return}
    status.textContent='等待 Meet 字幕，请开启 CC。';
    try{await (loading??=load());if(box.hidden)return;clearInterval(timer);timer=setInterval(scan,200);document.addEventListener('click',select,true);scan()}catch(e){loading=null;status.textContent=e.message}
  };
})();
