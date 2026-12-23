import {alias,Rejection} from '@rovewire-labs/common/session-exchange';
import {all,type ReadApi} from './catalog.js';
import type {Native} from './rpc.js';
export const presets=['read-only','workspace-write'].map(id=>({id,label:id,description:'on-request',selectable:true}));
export function policy(t:Native){
  const value={preset_id:t.activePermissionProfile?.id??null,sandbox:t.sandbox?.type??null,approval_policy:t.approvalPolicy??null,
    approvals_reviewer:t.approvalsReviewer??null,source:t.sandbox?'effective':'unknown',live:!!t.sandbox};
  return {...value,revision:alias(value)};
}
export function select(p:Native){
  const sandbox=p.preset_id??p.sandbox;
  if(!presets.some(v=>v.id===sandbox)||p.approval_policy&&p.approval_policy!=='on-request'||p.approvals_reviewer==='auto_review')
    throw new Rejection('unsupported_semantics');
  return {approvalPolicy:'on-request',approvalsReviewer:'user',sandboxPolicy:sandbox==='read-only'?{type:'readOnly'}:{type:'workspaceWrite'}};
}

export async function profiles(reader:ReadApi) {
  const data = await all(reader, 'permissionProfile/list', {});
  return data.map(p => ({
    id:p.id, label:p.id, description:p.description ?? '', selectable:p.allowed === true,
  }));
}

export async function namedProfile(reader:ReadApi, selection:Native) {
  const id = selection.preset_id;
  if (!id || Object.keys(selection).length !== 1 ||
      !(await profiles(reader)).some(p => p.id === id && p.selectable)) {
    throw new Rejection('unsupported_semantics');
  }
  return {permissions:id};
}
