import nodemailer from 'nodemailer';

const SUPA_URL = 'https://mpgwgiajercrukuinnnt.supabase.co';
const SUPA_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_PASS = process.env.GMAIL_APP_PASSWORD;
const EMAIL_PADRAO = process.env.EMAIL_PADRAO || GMAIL_USER;

if (!SUPA_KEY || !GMAIL_USER || !GMAIL_PASS) {
  console.error('Faltam variaveis nos Secrets do GitHub (SUPABASE_SERVICE_ROLE_KEY, GMAIL_USER ou GMAIL_APP_PASSWORD).');
  process.exit(1);
}

function extrairListaEmails(texto) {
  if (!texto) return [];
  return String(texto)
    .split(/[,;]+/)
    .map(s => s.trim().toLowerCase())
    .filter(s => s.includes('@'));
}

function normalizarTexto(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

// Usa a data atual no fuso horario de Brasilia (America/Sao_Paulo) para evitar erro de virada de dia em UTC
function diasRestantes(dataFimStr) {
  if (!dataFimStr) return null;
  const partesBr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date()).split('-').map(Number);

  const hojeUtc = Date.UTC(partesBr[0], partesBr[1] - 1, partesBr[2]);
  const [y, m, d] = String(dataFimStr).slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return null;
  return Math.round((Date.UTC(y, m - 1, d) - hojeUtc) / 86400000);
}

function formatarDataBr(iso) {
  if (!iso) return '—';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return d ? `${d}/${m}/${y}` : iso;
}

function formatarMoeda(v) {
  return Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function extrairMetaObs(obsRaw) {
  const s = String(obsRaw || '');
  const m = s.match(/<!--ADIT_META:(\{[\s\S]*?\})-->/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

// Calcula o valor da aba Divisao para contratos salvos na Etapa 7 dos processos de Credenciamento
function calcularValorDivisaoProcesso(proc, empId) {
  if (!proc || !empId) return 0;
  const itensAtivos = (proc.itens || []).filter(it => !it.situacao || it.situacao === 'ativo');
  const tipo = proc.tipo_julgamento || 'item';
  const semDiv = (tipo === 'item_ii' || tipo === 'lote_ii');
  const divs = proc.divisoes || {};
  let total = 0;
  for (const it of itensAtivos) {
    if ((it.empIds || []).includes(empId)) {
      const q = semDiv ? (Number(it.qtde) || 0) : ((divs[it.cod] && divs[it.cod][empId]) ? Number(divs[it.cod][empId]) : 0);
      if (q > 0) total += q * (Number(it.vunit) || 0);
    }
  }
  return total;
}

// Gatilho inteligente (Opcao B Hibrida):
// - Dispara nos marcos exatos de 30 dias e 20 dias (ou caso tenha pulado o marco sem enviar naquela faixa);
// - Dispara diariamente de 15 dias para baixo (15..0) e enquanto estiver vencido (< 0).
function ehGatilhoDeEnvioHoje(contrato, dias) {
  if (dias === null || dias > 30) return false;

  const horasDesdeUltimo = contrato.ultimo_alerta_em
    ? (Date.now() - Date.parse(contrato.ultimo_alerta_em)) / 3600000
    : Infinity;

  // Trava minima de 14h para evitar disparo duplicado no mesmo dia
  if (horasDesdeUltimo < 14) return false;

  // Critico (<= 15 dias) ou Vencido (< 0): dispara todos os dias
  if (dias <= 15) return true;

  // Faixa de 20 dias (16 a 20 dias): dispara no dia 20 (ou se ainda nao recebeu aviso nos ultimos 9 dias)
  if (dias <= 20) {
    return dias === 20 || horasDesdeUltimo >= 9 * 24;
  }

  // Faixa de 30 dias (21 a 30 dias): dispara no dia 30 (ou se nunca recebeu alerta antes)
  return dias === 30 || !contrato.ultimo_alerta_em;
}

async function buscarTabelaSupabase(endpoint) {
  const url = `${SUPA_URL}/rest/v1/${endpoint}`;
  const resp = await fetch(url, {
    headers: {
      apikey: SUPA_KEY,
      Authorization: `Bearer ${SUPA_KEY}`
    }
  });
  if (!resp.ok) {
    throw new Error(`Erro ao consultar Supabase [${endpoint}] (${resp.status}): ${await resp.text()}`);
  }
  return await resp.json();
}

async function obterTodosContratosUnificados() {
  const [rowsAditivos, rowsProcessos] = await Promise.all([
    buscarTabelaSupabase('contratos_aditivos?select=*&order=data_fim.asc'),
    buscarTabelaSupabase('processos?select=*')
  ]);

  const unificados = [];
  const idsAditivosVinculados = new Set();

  // 1) Contratos da Etapa 7 dos processos de Credenciamento (apenas empresas habilitadas)
  for (const p of (rowsProcessos || [])) {
    const habMap = new Map(
      (p.empresas || [])
        .filter(e => (e.situacao || 'habilitada') === 'habilitada')
        .map(e => [e.id, e])
    );

    for (const ct of (p.contratos || [])) {
      const emp = habMap.get(ct.empId);
      if (!emp) continue; // Ignora empresas inabilitadas ou desclassificadas

      const valDiv = calcularValorDivisaoProcesso(p, emp.id);
      const valorFinal = valDiv > 0 ? valDiv : (Number(ct.valor) || 0);

      // Verifica se este contrato do processo possui registro complementar em contratos_aditivos (ex.: com Termos Aditivos)
      const vinc = (rowsAditivos || []).find(a => {
        const meta = extrairMetaObs(a.obs);
        if (meta && meta.origProcId === p.id && meta.origCtId === ct.id) return true;
        return false;
      });

      if (vinc) {
        idsAditivosVinculados.add(vinc.id);
        unificados.push({
          ...vinc,
          _persistidoEmAditivos: true,
          numero_contrato: ct.numero || vinc.numero_contrato,
          numero_processo: p.numero || vinc.numero_processo,
          modalidade: 'Credenciamento',
          orgao: p.orgao || vinc.orgao || '—',
          municipio: p.municipio || vinc.municipio || '',
          empresa: emp.nome || vinc.empresa || '—',
          objeto: p.objeto || vinc.objeto || '',
          status: ct.status || vinc.status || 'vigente',
          valor_global: (Array.isArray(vinc.aditivos) && vinc.aditivos.length > 0 && Number(vinc.valor_global) > 0)
            ? Number(vinc.valor_global)
            : valorFinal
        });
      } else {
        unificados.push({
          id: `proc_${p.id}_${ct.id}`,
          _persistidoEmAditivos: false,
          _procId: p.id,
          _ctId: ct.id,
          numero_contrato: ct.numero || '',
          numero_processo: p.numero || '',
          modalidade: 'Credenciamento',
          orgao: p.orgao || '—',
          municipio: p.municipio || '',
          empresa: emp.nome || ct.empresaNome || '—',
          objeto: p.objeto || '',
          data_inicio: ct.dataAssinatura || null,
          data_fim: ct.vigenciaFim || null,
          valor_global: valorFinal,
          status: ct.status || 'vigente',
          alerta_ativo: ct.alertaAtivo !== false,
          alerta_email: ct.alertaEmail || '',
          ultimo_alerta_em: ct.ultimoAlertaEm || null,
          aditivos: []
        });
      }
    }
  }

  // 2) Contratos avulsos cadastrados ou importados na central de Monitoramento (Contratos & Aditivos)
  for (const c of (rowsAditivos || [])) {
    if (idsAditivosVinculados.has(c.id)) continue;
    if (String(c.id || '').startsWith('adit_leg_')) continue;
    const meta = extrairMetaObs(c.obs);
    if (meta && meta.origProcId) continue; // Contrato de processo removido ou inabilitado
    unificados.push({
      ...c,
      _persistidoEmAditivos: true
    });
  }

  return unificados;
}

async function marcarAlertaEnviadoAditivo(id) {
  const url = `${SUPA_URL}/rest/v1/contratos_aditivos?id=eq.${encodeURIComponent(id)}`;
  await fetch(url, {
    method: 'PATCH',
    headers: {
      apikey: SUPA_KEY,
      Authorization: `Bearer ${SUPA_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal'
    },
    body: JSON.stringify({ ultimo_alerta_em: new Date().toISOString() })
  });
}

async function marcarAlertaEnviadoEmProcessos(contratosProcEnviados) {
  if (!contratosProcEnviados.length) return;
  const porProc = new Map();
  for (const item of contratosProcEnviados) {
    if (!porProc.has(item._procId)) porProc.set(item._procId, new Set());
    porProc.get(item._procId).add(item._ctId);
  }

  const agoraIso = new Date().toISOString();
  for (const [procId, setCtIds] of porProc.entries()) {
    const rows = await buscarTabelaSupabase(`processos?id=eq.${encodeURIComponent(procId)}&select=contratos`);
    if (!rows || !rows[0] || !Array.isArray(rows[0].contratos)) continue;
    const contratosAtualizados = rows[0].contratos.map(ct =>
      setCtIds.has(ct.id) ? { ...ct, ultimoAlertaEm: agoraIso } : ct
    );
    const url = `${SUPA_URL}/rest/v1/processos?id=eq.${encodeURIComponent(procId)}`;
    await fetch(url, {
      method: 'PATCH',
      headers: {
        apikey: SUPA_KEY,
        Authorization: `Bearer ${SUPA_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal'
      },
      body: JSON.stringify({ contratos: contratosAtualizados })
    });
  }
}

function obterEstiloPrazo(dias) {
  if (dias < 0) {
    return { cor: '#ffffff', bg: '#dc2626', rotulo: `VENCIDO há ${Math.abs(dias)} dia(s)` };
  }
  if (dias === 0) {
    return { cor: '#991b1b', bg: '#fef2f2', rotulo: 'CRÍTICO — VENCE HOJE!' };
  }
  if (dias <= 15) {
    return { cor: '#b91c1c', bg: '#fef2f2', rotulo: `ALERTA 15D — Faltam ${dias} dia(s)` };
  }
  if (dias <= 20) {
    return { cor: '#c2410c', bg: '#ffedd5', rotulo: `ALERTA 20D — Faltam ${dias} dia(s)` };
  }
  return { cor: '#92400e', bg: '#fffbeb', rotulo: `ALERTA 30D — Faltam ${dias} dia(s)` };
}

async function executar() {
  const todos = await obterTodosContratosUnificados();

  // Todos os contratos ativos na janela de 30 dias (ou vencidos)
  const naJanela30d = todos
    .filter(c => c.alerta_ativo !== false && !['encerrado', 'rescindido'].includes(String(c.status || '').trim().toLowerCase()))
    .map(c => ({ c, dias: diasRestantes(c.data_fim) }))
    .filter(({ dias }) => dias !== null && dias <= 30)
    .sort((a, b) => a.dias - b.dias);

  // Verifica quais contratos atingiram gatilho de disparo hoje (30d, 20d, ou <= 15d / vencidos)
  const gatilhosHoje = naJanela30d.filter(({ c, dias }) => ehGatilhoDeEnvioHoje(c, dias));

  console.log(
    `Contratos monitorados: ${todos.length} | Na janela <= 30d: ${naJanela30d.length} | Gatilhos hoje (30/20/<=15d): ${gatilhosHoje.length}`
  );

  // Se nenhum contrato bateu gatilho hoje (ex.: so existe um contrato faltando 27 dias), nao envia spam
  if (!gatilhosHoje.length) return;

  const emailsAssessoria = extrairListaEmails(EMAIL_PADRAO);
  const porDestinatario = new Map();

  // Quando ha disparo hoje, inclui todos os contratos da janela de 30 dias daquele destinatario para nenhum sumir do boletim
  for (const item of naJanela30d) {
    const dests = new Set(emailsAssessoria);
    extrairListaEmails(item.c.alerta_email).forEach(e => dests.add(e));

    for (const email of dests) {
      if (!porDestinatario.has(email)) porDestinatario.set(email, []);
      porDestinatario.get(email).push(item);
    }
  }

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: GMAIL_USER, pass: GMAIL_PASS }
  });

  const contratosEnviados = new Map();

  for (const [emailDestino, lista] of porDestinatario.entries()) {
    // So envia para este destinatario se pelo menos 1 contrato da lista dele tiver gatilho hoje
    const temGatilhoParaEsteEmail = lista.some(({ c, dias }) => ehGatilhoDeEnvioHoje(c, dias));
    if (!temGatilhoParaEsteEmail) continue;

    const linhasHtml = lista.map(({ c, dias }) => {
      const qtdAdit = Array.isArray(c.aditivos) ? c.aditivos.length : 0;
      const proxAdit = `${qtdAdit + 1}º Termo Aditivo`;
      const { cor, bg, rotulo } = obterEstiloPrazo(dias);

      const mod = (c.modalidade || '').trim();
      const proc = (c.numero_processo || '').trim();
      const procInfo = proc
        ? (normalizarTexto(proc).includes(normalizarTexto(mod.split(' ')[0] || '')) ? proc : `${mod} ${proc}`.trim())
        : (mod || '—');

      const orgaoTxt = c.orgao && c.orgao !== '—' ? c.orgao : 'Órgão não informado';
      const empTxt = c.empresa && c.empresa !== '—' ? c.empresa : 'Contratado não informado';

      return `
        <tr>
          <td style="padding:10px;border-bottom:1px solid #e5e7eb">
            <span style="display:inline-block;padding:3px 8px;border-radius:12px;font-size:11px;font-weight:700;background:${bg};color:${cor};white-space:nowrap">${rotulo}</span>
          </td>
          <td style="padding:10px;border-bottom:1px solid #e5e7eb">
            <strong>Contrato ${c.numero_contrato}</strong><br>
            <span style="font-size:12px;color:#1d4ed8">${procInfo}</span>
          </td>
          <td style="padding:10px;border-bottom:1px solid #e5e7eb">
            <strong>${orgaoTxt}</strong>${c.municipio ? `<br><span style="font-size:12px;color:#6b7280">${c.municipio}</span>` : ''}
          </td>
          <td style="padding:10px;border-bottom:1px solid #e5e7eb">
            ${empTxt}${c.objeto ? `<br><span style="font-size:11px;color:#6b7280">${c.objeto}</span>` : ''}
          </td>
          <td style="padding:10px;border-bottom:1px solid #e5e7eb;white-space:nowrap">
            <strong>${formatarDataBr(c.data_fim)}</strong><br>
            <span style="font-size:11px;color:#6b7280">Aditivos: ${qtdAdit} (Próx: ${proxAdit})</span>
          </td>
          <td style="padding:10px;border-bottom:1px solid #e5e7eb;white-space:nowrap;font-weight:700">
            ${formatarMoeda(c.valor_global)}
          </td>
        </tr>`;
    }).join('');

    const qtd15 = lista.filter(x => x.dias <= 15).length;
    const qtd20 = lista.filter(x => x.dias >= 16 && x.dias <= 20).length;
    const qtd30 = lista.filter(x => x.dias >= 21 && x.dias <= 30).length;

    const htmlEmail = `
      <div style="font-family:Arial,sans-serif;max-width:880px;margin:0 auto;color:#18181b">
        <div style="background:#059669;color:#fff;padding:16px 20px;border-radius:10px 10px 0 0">
          <h2 style="margin:0;font-size:18px">📑 CredenciaGest — Alerta Automático de Vigências e Aditivos</h2>
          <p style="margin:4px 0 0;font-size:13px;opacity:0.92">
            ${lista.length} contrato(s) na janela de 30 dias · Marcos: 30d (${qtd30}) | 20d (${qtd20}) | ≤15d ou Vencidos (${qtd15})
          </p>
        </div>
        <div style="border:1px solid #e5e7eb;border-top:none;padding:16px;border-radius:0 0 10px 10px">
          <table style="width:100%;border-collapse:collapse;font-size:13px;text-align:left">
            <thead>
              <tr style="background:#f8f8f7;color:#71717a;font-size:11px;text-transform:uppercase">
                <th style="padding:8px 10px">Marco / Prazo</th>
                <th style="padding:8px 10px">Contrato / Processo</th>
                <th style="padding:8px 10px">Órgão</th>
                <th style="padding:8px 10px">Contratado / Objeto</th>
                <th style="padding:8px 10px">Fim Vigência</th>
                <th style="padding:8px 10px">Valor Atual</th>
              </tr>
            </thead>
            <tbody>${linhasHtml}</tbody>
          </table>
          <p style="font-size:12px;color:#71717a;margin-top:16px">
            Critério de disparo: marcos de <strong>30 dias</strong>, <strong>20 dias</strong> e alerta diário a partir de <strong>15 dias</strong> até a formalização do aditivo ou encerramento do contrato.
          </p>
        </div>
      </div>`;

    await transporter.sendMail({
      from: `"CredenciaGest Alertas" <${GMAIL_USER}>`,
      to: emailDestino,
      subject: `⚠️ [CredenciaGest] ${lista.length} contrato(s) em alerta de vigência / aditivo`,
      html: htmlEmail
    });
    console.log(`Boletim enviado com sucesso para: ${emailDestino}`);

    for (const { c, dias } of lista) {
      if (ehGatilhoDeEnvioHoje(c, dias)) {
        contratosEnviados.set(c.id, c);
      }
    }
  }

  // Atualiza data/hora do ultimo alerta enviado nas duas origens (contratos_aditivos e processos)
  const procPendentes = [];
  for (const c of contratosEnviados.values()) {
    if (c._persistidoEmAditivos) {
      await marcarAlertaEnviadoAditivo(c.id);
    } else if (c._procId && c._ctId) {
      procPendentes.push(c);
    }
  }
  await marcarAlertaEnviadoEmProcessos(procPendentes);
}

executar().catch(err => {
  console.error('Falha na rotina de alertas:', err);
  process.exit(1);
});
