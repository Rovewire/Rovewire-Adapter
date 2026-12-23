import {randomUUID} from 'node:crypto';
import {questions} from './compatibility.js';
import {alias,Rejection,fits,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import type {Channel,Native} from './rpc.js';

const decisions:Record<string,string>={allow_once:'accept',allow_session:'acceptForSession',decline:'decline',cancel:'cancel'};
let total=0;
function reject():never{throw new Rejection('unsupported_semantics')}
function present(method:string,p:Native){
  const kind=['command_approval','file_approval','permissions','request_user_input','elicitation'][questions.indexOf(method)];
  if(!kind||!fits(p,32768))return reject();
  const card:Native={interaction_id:randomUUID(),revision:randomUUID(),kind,state:'open',is_blocking:p.isBlocking!==false,
    available_decisions:[],scope:'once',prompt:[p.command,p.reason,p.grantRoot].filter(Boolean).join('\n'),
    ...(p.turnId?{turn_id:p.turnId}:{}),...(p.itemId?{call_id:p.itemId}:{})};
  const options=new Map<string,Native>();
  const rules:Native[]=[];
  const grants:Native[]=[];
  function rule(value:Native,kind:string,action:string){
    const id=alias(card.interaction_id,value);
    rules.push({id,kind,action,display:JSON.stringify(value)});options.set(id,value);
  }
  if(kind==='command_approval'||kind==='file_approval'){
    const offered=p.availableDecisions??Object.values(decisions);
    for(const [d,n]of Object.entries(decisions))if(offered.includes(n))card.available_decisions.push(d);
    if(kind==='command_approval'){
      for(const option of offered){
        const exec=option?.acceptWithExecpolicyAmendment?.execpolicy_amendment;
        const net=option?.applyNetworkPolicyAmendment?.network_policy_amendment;
        if(Array.isArray(exec)&&exec.length)rule(option,'exec','allow');
        if(['allow','deny'].includes(net?.action))rule(option,'network',net.action);
      }
      if(!p.availableDecisions&&p.proposedExecpolicyAmendment?.length)
        rule({acceptWithExecpolicyAmendment:{execpolicy_amendment:p.proposedExecpolicyAmendment}},'exec','allow');
      if(rules.length){card.rules=rules;card.available_decisions.push('allow_rule')}
    }
  }else if(kind==='permissions'){
    for(const key of ['network','fileSystem']){
      const value=p.permissions?.[key];
      if(!value)continue;
      const id=alias(key,value);
      options.set(id,{[key]:value});grants.push({id,kind:key.toLowerCase(),display:JSON.stringify(value)});
    }
    card.permissions=grants;card.available_decisions=grants.length?['allow_once','allow_session','decline']:['decline'];card.scope='turn';
  }else if(kind==='request_user_input'){
    if(Number.isSafeInteger(p.autoResolutionMs))card.deadline=String(Date.now()+p.autoResolutionMs);
    card.questions=p.questions.map((q:Native)=>({id:q.id,text:q.question,header:q.header??'',is_secret:!!q.isSecret,
      multiple:false,allow_custom:!!q.isOther||!q.options?.length,options:(q.options??[]).map((o:Native,i:number)=>({
        id:String(i),label:o.label,description:o.description??''}))}));
  }else{
    const form:Native={mode:p.mode,message:p.message};
    if(p.mode==='url'){
      const u=new URL(p.url);
      if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)return reject();
      form.url=u.href;
    }else if(p.mode==='form'){
      form.fields=Object.entries(p.requestedSchema.properties).map(([id,v])=>{
        const f=v as Native;
        if(!['boolean','integer','number','string'].includes(f.type)||
          Object.keys(f).some(k=>!['title','description','type','enum','minimum','maximum'].includes(k)))return reject();
        return {id,label:f.title??id,type:f.enum?'enum':f.type,required:p.requestedSchema.required?.includes(id)??false,
          ...(f.enum?{choices:f.enum.map((label:string)=>({id:label,label}))}:{}),
          ...(f.minimum!==undefined?{min:f.minimum}:{}),...(f.maximum!==undefined?{max:f.maximum}:{})};
      });
    }else return reject();
    card.form=form;card.available_decisions=['allow_once','decline','cancel'];
  }
  if(Buffer.byteLength(JSON.stringify([card,[...options]]))>32768)return reject();
  return {card,options};
}
function answer(card:Native,options:Map<string,Native>,a:Native){
  if(card.kind==='request_user_input'){
    if(!Array.isArray(a.answers)||a.answers.length!==card.questions.length)return reject();
    const answers:Native=Object.create(null);
    for(const [i,q]of card.questions.entries()){
      const v=a.answers[i];
      if(v.id!==q.id||q.is_secret||answers[q.id]||v.selected_ids.length+Number(v.custom!==undefined)!==1)return reject();
      const text=v.custom!==undefined?(q.allow_custom?v.custom:reject()):q.options.find((o:Native)=>o.id===v.selected_ids[0])?.label;
      if(typeof text!=='string')return reject();
      answers[q.id]={answers:[text]};
    }
    return {answers};
  }
  if(!card.available_decisions.includes(a.decision))return reject();
  if(card.kind==='permissions'){
    const permissions:Native={};
    if(a.decision!=='decline'){
      if(!a.grant_ids?.length)return reject();
      for(const id of a.grant_ids)Object.assign(permissions,options.get(id)??reject());
    }
    return {permissions,scope:a.decision==='allow_session'?'session':'turn'};
  }
  if(card.kind==='elicitation'){
    if(a.decision!=='allow_once'||card.form.mode==='url')return {action:decisions[a.decision],content:null};
    const fields=a.fields??{};
    if(Object.keys(fields).some(id=>!card.form.fields.some((f:Native)=>f.id===id)))return reject();
    for(const f of card.form.fields){
      if(!Object.hasOwn(fields,f.id)){if(f.required)return reject();continue}
      const v=fields[f.id];
      if(f.type==='enum'?!f.choices.some((o:Native)=>o.id===v):f.type==='integer'?!Number.isSafeInteger(v):typeof v!==f.type)return reject();
      if(v<f.min||v>f.max)return reject();
    }
    return {action:'accept',content:fields};
  }
  return {decision:a.decision==='allow_rule'?options.get(a.rule_id)??reject():decisions[a.decision]};
}
export class Interactions{
  private readonly cards=new Map<string,{card:Native;id:string|number;options:Map<string,Native>;timer?:NodeJS.Timeout}>();
  constructor(private readonly rpc:Channel,private readonly changed:(size:number)=>void){}
  open(method:string,p:Native,id:string|number){
    try{
      if(this.cards.size>=16||total>=64||[...this.cards.values()].some(v=>v.id===id))return reject();
      const value=present(method,p);
      const key=value.card.interaction_id;
      const timeout=value.card.deadline?{timer:setTimeout(()=>this.remove(key),Math.max(0,Number(value.card.deadline)-Date.now()))}:{};
      this.cards.set(key,{...value,id,...timeout});total++;this.changed(this.cards.size);
    }catch{this.rpc.reply(id,{code:-32601,message:'unsupported or unavailable'},true)}
  }
  list(){return [...this.cards.values()].map(v=>structuredClone(v.card))}
  private remove(key:string){
    clearTimeout(this.cards.get(key)?.timer);
    if(this.cards.delete(key)){total--;this.changed(this.cards.size)}
  }
  resolved(id:string|number){for(const [key,v] of this.cards)if(v.id===id)this.remove(key)}
  close(){for(const key of this.cards.keys())this.remove(key)}
  respond(x:LocalExchange){
    const key=String(x.body.interaction_id);
    const value=this.cards.get(key);
    if(!value||x.body.claim_id!==undefined||value.card.revision!==x.body.revision||x.if_match?.interaction_revision!==value.card.revision)
      throw new Rejection('interaction_expired');
    const result=answer(value.card,value.options,x.body.answer as Native);
    this.remove(key);
    try{this.rpc.reply(value.id,result)}catch{throw new Rejection('outcome_unknown')}
  }
}
