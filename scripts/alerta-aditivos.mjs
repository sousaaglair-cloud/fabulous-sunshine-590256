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

function diasRestantes(dataFimStr) {
  if (!dataFimStr) return null;
  const hoje = new Date();
  const hojeUtc = Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), hoje.getUTCDate());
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

function deveDispararHoje(contrato, dias) {
  const antecedencia = Number(contrato.antecedencia_dias) || 30;
  if (dias === null || dias > antecedencia) return false;

  // Faltando 15 dias ou menos (ou vencido): alerta diario
  if (dias <= 15) {
    if (!contrato.ultimo_alerta_em) return true;
    const horasDesdeUltimo = (Date.now() - Date.parse(contrato.ultimo_alerta_em)) / 3600000;
    return horasDesdeUltimo >= 20;
  }

  // Acima de 15 dias (dentro da antecedencia): lembrete a cada 7 dias
  if (!contrato.ultimo_alerta_em) return true;
  const diasDesdeUltimo = (Date.now() - Date.parse(contrato.ultimo_alerta_em)) / 86400000;
  return diasDesdeUltimo >= 6.8;
}

async function buscarContratos() {
  const url = `${SUPA_URL}/rest/v1/contratos_aditivos?select=*&order=data_fim.asc`;
  const resp = await fetch(url, {
    headers: {
      apikey: SUPA_KEY,
      Authorization: `Bearer ${SUPA_KEY}`
    }
  });
  if (!resp.ok) {
    throw new Error(`Erro ao consultar Supabase (${resp.status}): ${await resp.text()}`);
  }
  return await resp.json();
}

async function marcarAlertaEnviado(id) {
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

async function executar() {
  const todos = await buscarContratos();
  const candidatos = todos
    .filter(c => c.alerta_ativo !== false && c.status !== 'encerrado')
    .map(c => ({ c, dias: diasRestantes(c.data_fim) }))
    .filter(({ c, dias }) => deveDispararHoje(c, dias));

  console.log(`Total de contratos lidos: ${todos.length} | Alertas para enviar hoje: ${candidatos.length}`);
  if (!candidatos.length) return;

  const emailsAssessoria = extrairListaEmails(EMAIL_PADRAO);
  const porDestinatario = new Map();

  for (const item of candidatos) {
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

  for (const [emailDestino, lista] of porDestinatario.entries()) {
    const linhasHtml = lista.map(({ c, dias }) => {
      const qtdAdit = Array.isArray(c.aditivos) ? c.aditivos.length : 0;
      const proxAdit = `${qtdAdit + 1}º Termo Aditivo`;
      let cor = '#92400e', bg = '#fffbeb', rotulo = `Vence em ${dias} dia(s)`;
      if (dias < 0) { cor = '#991b1b'; bg = '#fef2f2'; rotulo = `VENCIDO há ${Math.abs(dias)} dia(s)`; }
      else if (dias === 0) { cor = '#991b1b'; bg = '#fef2f2'; rotulo = 'VENCE HOJE!'; }
      else if (dias <= 15) { cor = '#b91c1c'; bg = '#fef2f2'; rotulo = `CRÍTICO — Faltam ${dias} dia(s)`; }

      const procInfo = c.numero_processo ? `${c.modalidade || ''} ${c.numero_processo}`.trim() : (c.modalidade || '—');

      return `
        <tr>
          <td style="padding:10px;border-bottom:1px solid #e5e7eb">
            <span style="display:inline-block;padding:3px 8px;border-radius:12px;font-size:11px;font-weight:700;background:${bg};color:${cor}">${rotulo}</span>
          </td>
          <td style="padding:10px;border-bottom:1px solid #e5e7eb">
            <strong>Contrato ${c.numero_contrato}</strong><br>
            <span style="font-size:12px;color:#1d4ed8">${procInfo}</span>
          </td>
          <td style="padding:10px;border-bottom:1px solid #e5e7eb">
            <strong>${c.orgao}</strong>${c.municipio ? `<br><span style="font-size:12px;color:#6b7280">${c.municipio}</span>` : ''}
          </td>
          <td style="padding:10px;border-bottom:1px solid #e5e7eb">
            ${c.empresa}${c.objeto ? `<br><span style="font-size:11px;color:#6b7280">${c.objeto}</span>` : ''}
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

    const htmlEmail = `
      <div style="font-family:Arial,sans-serif;max-width:860px;margin:0 auto;color:#18181b">
        <div style="background:#059669;color:#fff;padding:16px 20px;border-radius:10px 10px 0 0">
          <h2 style="margin:0;font-size:18px">📑 CredenciaGest — Alerta Automático de Vigências e Aditivos</h2>
          <p style="margin:4px 0 0;font-size:13px;opacity:0.9">${lista.length} contrato(s) dentro do prazo de atenção ou vencidos</p>
        </div>
        <div style="border:1px solid #e5e7eb;border-top:none;padding:16px;border-radius:0 0 10px 10px">
          <table style="width:100%;border-collapse:collapse;font-size:13px;text-align:left">
            <thead>
              <tr style="background:#f8f8f7;color:#71717a;font-size:11px;text-transform:uppercase">
                <th style="padding:8px 10px">Prazo</th>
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
            Assim que o Termo Aditivo for formalizado e lançado no sistema (ou o contrato for marcado como Encerrado), este alerta é encerrado automaticamente.
          </p>
        </div>
      </div>`;

    await transporter.sendMail({
      from: `"CredenciaGest Alertas" <${GMAIL_USER}>`,
      to: emailDestino,
      subject: `⚠️ [CredenciaGest] ${lista.length} contrato(s) próximos do vencimento / aditivo`,
      html: htmlEmail
    });
    console.log(`Boletim enviado com sucesso para: ${emailDestino}`);
  }

  for (const { c } of candidatos) {
    await marcarAlertaEnviado(c.id);
  }
}

executar().catch(err => {
  console.error('Falha na rotina de alertas:', err);
  process.exit(1);
});
