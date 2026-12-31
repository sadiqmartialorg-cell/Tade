// Use the existing label for the accessible name and the tooltip, including in dynamic tables.
const paths = {
  close:'M6 6l12 12M18 6L6 18',
  next:'M9 5l7 7-7 7',
  previous:'M15 5l-7 7 7 7',
  back:'M20 12H4m7-7-7 7 7 7',
  download:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  template:'M5 3h10l4 4v14H5ZM14 3v5h5M8 12h8M8 16h8M12 12v8',
  upload:'M12 16V4m-5 5 5-5 5 5M4 16v4h16v-4',
  edit:'M4 16L16 4q2-2 4 0t0 4L8 20l-5 1ZM14 6l4 4',
  copy:'M9 9h11v12H9ZM15 6V3H4v12h2',
  filter:'M3 5h18l-7 8v6l-4 2v-8Z',
  history:'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v6l3 2',
  email:'M3 5h18v14H3ZM3 6l9 7 9-7',
}
function iconFor(label){
  if(/^Download .*template$/i.test(label)) return 'template'
  if(/^(Download|Export)( .*CSV)?$/i.test(label)) return 'download'
  if(/^(Import|Upload)( .*CSV)?$/i.test(label)) return 'upload'
  return {Close:'close','×':'close',Next:'next',Previous:'previous','Back to requirements':'back',
    Edit:'edit',Duplicate:'copy','Apply filters':'filter','Activity history':'history','Email queue':'email'}[label]
}
function decorate(button){
  if(button.firstElementChild||!button.matches('button')) return
  const label=button.textContent.trim()
  const icon=iconFor(label)
  if(!Object.hasOwn(paths,icon)) return
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg')
  svg.setAttribute('viewBox','0 0 24 24')
  svg.setAttribute('aria-hidden','true')
  const path=document.createElementNS(svg.namespaceURI,'path')
  path.setAttribute('d',paths[icon])
  svg.append(path)
  const caption=document.createElement('span')
  caption.className='pm-sr'
  caption.textContent=label
  button.replaceChildren(svg,caption)
  button.classList.add('action-icon')
  button.title=button.getAttribute('aria-label')||label
}
document.querySelectorAll('button').forEach(decorate)
new MutationObserver(records=>{
  for(const {target,addedNodes} of records){
    if(target.nodeName==='BUTTON') decorate(target)
    for(const node of addedNodes){
      if(node.nodeType!==1) continue
      if(node.nodeName==='BUTTON') decorate(node)
      else node.querySelectorAll('button').forEach(decorate)
    }
  }
}).observe(document.body,{childList:true,subtree:true})
