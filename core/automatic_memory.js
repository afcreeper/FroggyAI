import { ensureAuthSchema } from "../auth/service.js";

export function extractAutomaticMemoryCandidates(message){
 const text=String(message||"").trim();
 if(!text||text.length>1200)return [];
 const sensitive=/\b(password|passcode|api[_ -]?key|secret|token|credit card|debit card|bank account|\d{10,}|email address|phone number|home address|street address|live at|i live in|i am \d{1,2}|i'm \d{1,2}|my age|birthday|born on|diagnos|medication|medical|health condition|religion|hindu|muslim|christian|sikh|buddhist|jewish|atheist|political party|political view|sexual orientation|gay|lesbian|bisexual|transgender|school name|student id)\b/i;
 if(sensitive.test(text))return [];
 const candidates=text.split(/(?<=[.!?])\s+|\n+/).map(s=>s.trim()).filter(s=>s.length>=12&&s.length<=240);
 const memoryPattern=/^(?:i am |i'm |i like |i love |i enjoy |i prefer |i use |i study |i play |i build |i'm building |i am building |i'm working on |i am working on |my project is |my goal is |my favorite (?:game|book|subject|language|tool) is |i usually use |i want to learn )/i;
 return candidates.filter(s=>memoryPattern.test(s)&&!sensitive.test(s)).slice(0,3);
}
export async function saveAutomaticMemories(env,message,enabled,auth=null){
 if(!enabled||!env.DB)return 0;
 const candidates=extractAutomaticMemoryCandidates(message);let saved=0;
 const isUser=auth&&auth.mode==="user"&&auth.user?.id;
 if(isUser)await ensureAuthSchema(env.DB);
 for(const content of candidates){
  if(isUser){
   const exists=await env.DB.prepare("SELECT id FROM user_memories WHERE user_id=? AND lower(content)=lower(?) LIMIT 1").bind(auth.user.id,content).first();
   if(exists)continue;
   await env.DB.prepare("INSERT INTO user_memories(user_id,content) VALUES(?,?)").bind(auth.user.id,content).run();
  }else{
   const exists=await env.DB.prepare("SELECT id FROM memories WHERE lower(content)=lower(?) LIMIT 1").bind(content).first();
   if(exists)continue;
   await env.DB.prepare("INSERT INTO memories(content) VALUES(?)").bind(content).run();
  }
  saved++;
 }
 return saved;
}
