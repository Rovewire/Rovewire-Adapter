// Never infer a decision from a tool, option kind, or list position. Native
// option IDs survive the full round trip, including multiple "always" choices.
const text = value => typeof value === 'string' && value.length > 0;
const cancelled = () => ({ outcome:{ outcome:'cancelled' } });
export function invalidParams() {
  throw Object.assign(new Error('invalid_request'), { rpcCode:-32602 });
}

async function approval(input, ask) {
  if (!input.options.length || input.options.some(v => !text(v.id) || !text(v.label))) invalidParams();
  const id = await ask({ kind:'approval', ...input });
  if (id !== null && !input.options.some(option => option.id === id)) invalidParams();
  return id;
}

// An edit can include the same file bodies in its arguments and in the
// formatted diff. Only fold an exact match in the already-sanitized view.
// Keep the readable preview, any additional arguments and all native text.
function approvalDetails(events, tool) {
  const details = events.approvalDetails(tool);
  const { description } = details;
  const input = tool.rawInput;
  const diff = Array.isArray(tool.content) && tool.content.findLast(part => part?.type === 'diff');
  if (!input || typeof input !== 'object' || typeof diff?.oldText !== 'string' ||
      typeof diff.newText !== 'string' || !description) return details;
  const preview = '\nBefore\n' + diff.oldText + '\nAfter\n' + diff.newText;
  if (!description.endsWith(preview)) return details;
  for (const [before, after] of [['oldText','newText'], ['oldString','newString'],
    ['old_text','new_text'], ['old_string','new_string']]) {
    if (input[before] !== diff.oldText || input[after] !== diff.newText) continue;
    // Match only a whole, projected argument record. Never serialize raw
    // metadata into the card or rewrite JSON embedded in a message or diff.
    const lines = description.slice(0, -preview.length).split('\n');
    const index = lines.findLastIndex(line => line.startsWith('{') && line.endsWith('}'));
    if (index < 0) return details;
    try {
      const args = JSON.parse(lines[index]);
      if (args[before] !== diff.oldText || args[after] !== diff.newText) return details;
      lines[index] = JSON.stringify({ ...args, [before]:'[see Before]', [after]:'[see After]' });
    } catch { return details; }
    return { ...details, description:lines.join('\n') + preview };
  }
  return details;
}

async function answers(input, ask) {
  const { questions } = input;
  if (!questions.length) invalidParams();
  const result = await ask({ kind:'question', ...input });
  if (result === null || (input.allowDecline && result?.decision === 'decline')) return result;
  if (!Array.isArray(result?.answers) || result.answers.length !== questions.length) invalidParams();
  for (const [index, row] of result.answers.entries()) {
    const q = questions[index];
    if (!Array.isArray(row) || !row.every(v => typeof v === 'string') ||
        !q.multiple && row.length > 1 ||
        q.options && row.some(id => !q.options.some(o => o.id === id))) invalidParams();
  }
  return result;
}

function formChoices(schema) {
  if (schema.type === 'boolean') return [{ id:'true', label:'Yes' }, { id:'false', label:'No' }];
  if (Array.isArray(schema.enum)) {
    return schema.enum.map((id, i) => ({ id, label:schema.enumNames?.[i] ?? id }));
  }
  const choices = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(choices)) {
    return choices.map(o => ({ id:o.const, label:[o.title ?? o.const, o.description].filter(text).join('\n') }));
  }
}

// Use the same conversion for preflight in the pending card and for the
// native response. A rejected value must be correctable on the original card.
function formNumber(schema, value) {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())) return;
  const number = Number(value);
  if (!Number.isFinite(number) || (schema.type === 'integer' && !Number.isSafeInteger(number)) ||
      (typeof schema.minimum === 'number' && number < schema.minimum) ||
      (typeof schema.maximum === 'number' && number > schema.maximum)) return;
  return number;
}

function formField([id, schema], required) {
  if (!['string','array','boolean','number','integer'].includes(schema?.type)) invalidParams();
  const multiple = schema.type === 'array';
  const field = multiple ? schema.items : schema;
  if (!field) invalidParams();
  const options = formChoices(field);
  if (options && (!options.length || options.some(o => !text(o.id) || !text(o.label)))) invalidParams();
  const numeric = schema.type === 'number' || schema.type === 'integer';
  return { id, label:[schema.title || id, schema.description].filter(text).join('\n'), multiple,
    required:required.has(id),
    ...(numeric && { validate:value => formNumber(schema, value) !== undefined }),
    ...(options && { options }) };
}

function formValue(schema, values) {
  const { type } = schema;
  const [value] = values;
  if (type === 'array') return values;
  if (type === 'boolean') return value === 'true';
  if (type === 'integer' || type === 'number') {
    const number = formNumber(schema, value);
    if (number === undefined) invalidParams();
    return number;
  }
  return value;
}

async function elicit({ mode, message, requestedSchema:schema }, ask) {
  if (mode !== 'form' || schema?.type !== 'object' || !schema.properties ||
      typeof schema.properties !== 'object' || Array.isArray(schema.properties) ||
      (schema.required != null && !Array.isArray(schema.required))) invalidParams();
  const fields = Object.entries(schema.properties);
  const required = new Set(schema.required);
  const questions = fields.map(field => formField(field, required));
  const result = await answers({ title:message, questions, allowDecline:true }, ask);
  if (result === null) return { action:'cancel' };
  if (result.decision === 'decline') return { action:'decline' };
  const content = Object.fromEntries(fields.flatMap(([id, field], i) => {
    const row = result.answers[i];
    if (row.length) return [[id, formValue(field, row)]];
    if (required.has(id)) invalidParams();
    return [];
  }));
  return { action:'accept', content };
}

async function cursorQuestions(params, ask) {
  if (!Array.isArray(params.questions)) invalidParams();
  const questions = params.questions.map(q => ({
    id:q.id, label:q.prompt, multiple:q.allowMultiple === true,
    options:q.options.map(({id, label}) => ({ id, label })),
  }));
  const result = await answers({ title:params.title, questions }, ask);
  if (result === null) return cancelled();
  return { outcome:{ outcome:'answered', answers:questions.map((q, i) => ({
    questionId:q.id, selectedOptionIds:result.answers[i],
  })) } };
}

export async function respond(method, params, events, ask) {
  if (method === 'elicitation/create') return elicit(params, ask);
  if (method === 'cursor/ask_question') return cursorQuestions(params, ask);
  if (method === 'cursor/create_plan') {
    if (!text(params.plan)) invalidParams();
    const outcome = await approval({
      title:params.name || 'Plan', description:[params.overview, params.plan].filter(text).join('\n'),
      options:[
        { id:'accepted', label:'Accept plan', kind:'allow_once' },
        { id:'rejected', label:'Reject plan', kind:'reject_once' },
      ],
    }, ask);
    return outcome === null ? cancelled() : { outcome:{ outcome } };
  }
  if (method === 'session/request_permission') {
    if (!params.toolCall || !Array.isArray(params.options)) invalidParams();
    const optionId = await approval({
      ...approvalDetails(events, params.toolCall),
      options:params.options.map(o => ({ id:o.optionId, label:o.name, kind:o.kind })),
    }, ask);
    return optionId === null ? cancelled() : { outcome:{ outcome:'selected', optionId } };
  }
}
