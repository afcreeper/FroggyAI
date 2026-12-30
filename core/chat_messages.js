const INVISIBLE_CHARS_RE = /[\u200B-\u200D\u2060\uFEFF]/g;
export function stripInvisibleChars(value){
 return String(value||"").replace(INVISIBLE_CHARS_RE,"");
}
export function extractMessageText(content){
 if(typeof content==="string")return stripInvisibleChars(content).trim();
 if(Array.isArray(content)){
  return stripInvisibleChars(
   content.map(part=>typeof part==="string"?part:(part&&part.type==="text"&&typeof part.text==="string"?part.text:"")).join("\n")
  ).trim();
 }
 return "";
}
export function normalizeChatMessages(rawMessages){
 if(!Array.isArray(rawMessages)||!rawMessages.length){
  return {ok:false,error:"Please send a message."};
 }
 // Validate the raw latest message explicitly so a trailing empty or invisible-only
 // user turn is never silently dropped in favor of an older user message.
 const rawLast=rawMessages[rawMessages.length-1];
 if(!rawLast||rawLast.role!=="user"){
  return {ok:false,error:"Your latest message must be a user message."};
 }
 let rawLastText=extractMessageText(rawLast.content);
 if(!rawLastText){
  return {ok:false,error:"Please send a non-empty message."};
 }
 // Detect and strip portable /think on the raw latest user turn BEFORE merging
 // consecutive turns so a preceding unanswered user turn cannot mask /think.
 let slashThink=false,slashGithub=false;
 if(/^\/think(?:\s|$)/i.test(rawLastText)){
  rawLastText=rawLastText.replace(/^\/think\s*/i,"").trim();
  if(!rawLastText)return {ok:false,error:"Add a message after /think, for example: /think explain how neural networks learn."};
  slashThink=true;
 }
 if(/^\/github(?:\s|$)/i.test(rawLastText)){
  rawLastText=rawLastText.replace(/^\/github\s*/i,"").trim();
  if(!rawLastText)return {ok:false,error:"Add a GitHub request after /github, for example: /github read the README.md file."};
  slashGithub=true;
 }
 // Explicit MCP-style commands enter the authorized MCP console flow.
 let isMcpCall=false;
 if(/^\s*mcp_call\s*:/i.test(rawLastText)){isMcpCall=true;slashGithub=true;}
 const windowSlice=rawMessages.slice(-16);
 const normalized=[];
 for(let i=0;i<windowSlice.length;i++){
  const m=windowSlice[i];
  if(!m||(m.role!=="user"&&m.role!=="assistant"))continue;
  const isLastRaw=i===windowSlice.length-1;
  const text=isLastRaw?rawLastText:extractMessageText(m.content);
  if(!text)continue;
  const maxLen=m.role==="user"?30000:8000;
  const clipped=text.slice(0,maxLen);
  const prev=normalized[normalized.length-1];
  // Merge consecutive same-role turns so chat templates receive strict alternating turns,
  // preserving the latest turn in full if the combined text exceeds maxLen.
  if(prev&&prev.role===m.role){
   const remaining=maxLen-clipped.length-2;
   prev.content=remaining>0?prev.content.slice(0,remaining)+"\n\n"+clipped:clipped;
  }else{
   normalized.push({role:m.role,content:clipped});
  }
 }
 // Drop leading assistant messages left over after windowing so user always starts the dialogue.
 while(normalized.length&&normalized[0].role==="assistant"){
  normalized.shift();
 }
 if(!normalized.length||normalized[normalized.length-1].role!=="user"){
  return {ok:false,error:"Your latest message must be a user message."};
 }
 return {ok:true,messages:normalized,slashThink,slashGithub,isMcpCall};
}
export function looksLikeEmptyMessageReply(text){
 if(typeof text!=="string")return false;
 const t=text.trim();
 if(!t)return false;
 return /\b(?:looks like|seems(?: like)?|appears(?: that)?)\s+(?:your\s+)?(?:message|prompt|input)\s+(?:was|is)\s+(?:empty|blank)\b|\byou\s+(?:sent|submitted)\s+an?\s+(?:empty|blank)\s+(?:message|prompt)\b|\byou\s+didn['’]t\s+(?:send|include|provide)\s+(?:a|any)\s+message\b/i.test(t);
}
export function userAskedAboutEmptyMessage(messages){
 const last=[...messages].reverse().find(m=>m&&m.role==="user"&&typeof m.content==="string");
 return Boolean(last&&/\b(?:empty|blank)\s+(?:message|prompt|input)|message\s+was\s+empty/i.test(last.content));
}
export function flattenMessagesForGemmaRetry(messages){
 const sysParts=[];
 const chatTurns=[];
 for(const m of messages){
  if(!m||typeof m.content!=="string")continue;
  const text=m.content.trim();
  if(!text)continue;
  if(m.role==="system")sysParts.push(text);
  else chatTurns.push({role:m.role,content:text});
 }
 const latestUserIdx=chatTurns.map(t=>t.role).lastIndexOf("user");
 const latestUser=latestUserIdx>=0?chatTurns[latestUserIdx]:null;
 const priorTurns=latestUserIdx>0
  ?chatTurns.slice(0,latestUserIdx).map(t=>(t.role==="user"?"User":"Assistant")+": "+t.content)
  :[];
 const body=(sysParts.length?sysParts.join("\n\n")+"\n\n":"")+
  (priorTurns.length?"Conversation so far:\n"+priorTurns.join("\n\n")+"\n\n":"")+
  "Latest user message:\n"+(latestUser?latestUser.content:"");
 return [{role:"user",content:body.trim()}];
}
export function extractGemmaNeurons(result){
 const candidates=[result?.usage?.neurons,result?.meta?.usage?.neurons,result?.result?.usage?.neurons,result?.result?.meta?.usage?.neurons];
 for(const value of candidates){const n=Number(value);if(value!==null&&value!==undefined&&Number.isFinite(n)&&n>=0)return n;}
 return null;
}
export function extractGemmaContent(result){
 const directCandidates=[
  result?.choices?.[0]?.message?.content,
  result?.result?.choices?.[0]?.message?.content,
  result?.response,
  result?.result?.response,
  result?.output_text,
  result?.generated_text,
  result?.output
 ];
 for(const c of directCandidates){
  if(typeof c==="string"&&c.trim())return c.trim();
  if(Array.isArray(c)){
   const joined=c.map(p=>typeof p==="string"?p:p?.text||"").join("").trim();
   if(joined)return joined;
  }
 }
 return "";
}
export function logGemmaShape(event,messages,options,extra={}){
 const last=messages[messages.length-1];
 console.warn("[FroggyAI][gemma]",JSON.stringify({
  event,
  turnCount:messages.length,
  hasSystem:messages.some(m=>m.role==="system"),
  lastRole:last?.role||null,
  lastContentLength:typeof last?.content==="string"?last.content.length:0,
  thinkingMode:options.thinkingMode===true,
  ...extra
 }));
}
