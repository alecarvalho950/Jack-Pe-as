const express = require('express');
const cors    = require('cors');
const cron    = require('node-cron');
require('dotenv').config();
const mongoose = require('mongoose');
const jwt      = require('jsonwebtoken');
const axios    = require('axios');
const crypto   = require('crypto');

const app  = express();
const PORT = process.env.PORT || 3000;
const allowedOrigins = [
    "https://jackpecas.com.br",
    "https://www.jackpecas.com.br",
    "https://jack-pe-as.vercel.app"
];

if (process.env.ALLOW_LOCAL_FRONTEND === 'true') {
    allowedOrigins.push("http://localhost:5500", "http://127.0.0.1:5500");
}

// Configuração do Servidor HTTP + Socket.io
const http = require('http').createServer(app);
const io = require('socket.io')(http, {
    cors: {
        origin: allowedOrigins,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE"]
    }
});

// Canal global de conexões para monitoramento
io.on('connection', (socket) => {
    console.log(`🔌 [SOCKET] Novo cliente conectado: ${socket.id}`);
    
    socket.on('disconnect', () => {
        console.log(`❌ [SOCKET] Cliente desconectado: ${socket.id}`);
    });
});

// Compartilha o 'io' globalmente para ser usado dentro das funções de webhook se necessário
global.io = io;

// ============================================================
// RATE LIMITER + RETRY
// ============================================================

const MAX_CONCURRENT = 2;
const BASE_DELAY_MS  = 600;
const MAX_RETRIES    = 4;
const RETRY_BASE_MS  = 1000;

let activeCalls = 0;

async function blingRequest(config, retries = 0) {
    while (activeCalls >= MAX_CONCURRENT) {
        await sleep(100);
    }
    activeCalls++;
    try {
        await sleep(BASE_DELAY_MS);
        return await axios(config);
    } catch (err) {
        const status = err.response?.status;
        if ((status === 429 || status >= 500) && retries < MAX_RETRIES) {
            const waitMs = RETRY_BASE_MS * Math.pow(2, retries);
            console.warn(`⚠️  Bling ${status}. Retry ${retries + 2}/${MAX_RETRIES + 1} em ${waitMs}ms...`);
            await sleep(waitMs);
            activeCalls--;
            return blingRequest(config, retries + 1);
        }
        throw err;
    } finally {
        activeCalls--;
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function runInBatches(tasks, batchSize = MAX_CONCURRENT) {
    const results = [];
    for (let i = 0; i < tasks.length; i += batchSize) {
        const batch = tasks.slice(i, i + batchSize).map(fn => fn());
        results.push(...await Promise.allSettled(batch));
    }
    return results;
}

// ============================================================
// BANCO DE DADOS
// ============================================================

mongoose.connect(process.env.MONGO_URI)
    .then(() => {
        console.log("✅ Conectado ao MongoDB Atlas para JACK PEÇAS!");
    })
    .catch(err => console.error("❌ Erro ao conectar ao MongoDB:", err));

// ============================================================
// SCHEMAS E MODELOS
// ============================================================

const BlingToken = mongoose.model('BlingToken', new mongoose.Schema({
    access_token:  String,
    refresh_token: String,
    expires_at:    Date
}));

const Category = mongoose.model('Category', new mongoose.Schema({
    name:          { type: String, required: true },
    subcategories: [String]
}));

const Attribute = mongoose.model('Attribute', new mongoose.Schema({
    category: String,
    name:     String,
    type:     String,
    options:  [mongoose.Schema.Types.Mixed]
}));

// ── CORREÇÃO 1: campo blingId adicionado ao variationItemSchema ──────────────
const variationItemSchema = new mongoose.Schema({
    blingId: { type: String },          // ID único do filho no Bling (necessário para correlação de webhooks)
    sku:     { type: String },
    name:    { type: String },
    price:   { type: Number, default: 0 },
    stock_by_store: {
        SaoRoque: { type: Number, default: 0 },
        Cotia:    { type: Number, default: 0 },
        Ibiuna:   { type: Number, default: 0 }
    },
    type:  { type: String },
    value: { type: String }
}, { _id: false });

const productSchema = new mongoose.Schema({
    blingId:  { type: String, unique: true, sparse: true },
    sku:      { type: String },
    name:     { type: String, required: true },
    price:    { type: Number, required: true },
    stock_by_store: {
        SaoRoque: { type: Number, default: 0 },
        Cotia:    { type: Number, default: 0 },
        Ibiuna:   { type: Number, default: 0 }
    },
    category:      { type: String },
    subcategory:   { type: String },
    hasVariations: { type: Boolean, default: false },
    variations:    [variationItemSchema],
    attributes:    { type: Map, of: mongoose.Schema.Types.Mixed, default: {} },
    createdAt:     { type: Date, default: Date.now },
    updatedAt:     { type: Date, default: Date.now }
});
const Product = mongoose.model('Product', productSchema);

const Analytics = mongoose.model('Analytics', (() => {
    const s = new mongoose.Schema({
        type:      { type: String, required: true, enum: ['pageview', 'click_whatsapp', 'select_store'] },
        location:  { type: String, required: true, enum: ['sao_roque', 'cotia', 'ibiuna', 'geral'], default: 'geral' },
        isNewUser: { type: Boolean, required: true, default: false },
        createdAt: { type: Date, default: Date.now }
    });
    s.index({ createdAt: 1 });
    return s;
})());

// SCHEMA DE PROMOÇÃO
const promotionSchema = new mongoose.Schema({
    title: { type: String, required: true },
    type: { type: String, enum: ['standard', 'flash'], default: 'standard' },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    status: { type: String, enum: ['agendada', 'ativa', 'finalizada', 'cancelada'], default: 'agendada' },
    items: [{
        productId: { type: String, required: true },
        blingId: String,
        variantBlingId: String,
        name: String,
        sku: String,
        originalPrice: Number,
        promoPrice: Number,
        isVariation: Boolean
    }],
    createdAt: { type: Date, default: Date.now }
});

const Promotion = mongoose.model('Promotion', promotionSchema);

// ============================================================
// FUNÇÕES AUXILIARES
// ============================================================

function createCatalogPublicId(kind, value) {
    const secret = process.env.PUBLIC_ID_SECRET || process.env.JWT_SECRET;
    if (!secret) throw new Error("PUBLIC_ID_SECRET ou JWT_SECRET precisa estar configurado.");
    const digest = crypto.createHmac('sha256', secret).update(`${kind}:${String(value)}`).digest('hex');
    return `${kind}_${digest}`;
}

function normalizeCatalogStore(value) {
    if (!value) return null;
    const normalized = String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[\s_-]/g, '');
    return ({ saoroque: 'SaoRoque', cotia: 'Cotia', ibiuna: 'Ibiuna' })[normalized] || null;
}

function sanitizeStoreStock(stock = {}, storeKey = null) {
    if (!storeKey) return {};
    return { [storeKey]: stock?.[storeKey] ?? 0 };
}

function sanitizeProductForCatalog(product, storeKey = null) {
    const data = product?.toObject ? product.toObject({ flattenMaps: true }) : product;
    if (!data) return null;
    const productId = createCatalogPublicId('product', data._id || data.id);
    const attributes = data.attributes instanceof Map
        ? Object.fromEntries(data.attributes.entries())
        : data.attributes || {};

    return {
        id: productId,
        name: data.name,
        price: data.price,
        stock_by_store: sanitizeStoreStock(data.stock_by_store, storeKey),
        category: data.category,
        subcategory: data.subcategory,
        hasVariations: data.hasVariations,
        variations: (data.variations || []).map((variation, index) => ({
            id: createCatalogPublicId('variant', variation.blingId || variation._id || `${data._id || data.id}:${index}`),
            name: variation.name,
            price: variation.price,
            stock_by_store: sanitizeStoreStock(variation.stock_by_store, storeKey),
            type: variation.type,
            value: variation.value
        })),
        attributes
    };
}

function sanitizePromotionForCatalog(promotion) {
    const data = promotion?.toObject ? promotion.toObject() : promotion;
    return {
        id: createCatalogPublicId('promotion', data._id || data.id),
        title: data.title,
        type: data.type,
        startDate: data.startDate,
        endDate: data.endDate,
        status: data.status,
        items: (data.items || []).map(item => ({
            productId: createCatalogPublicId('product', item.productId),
            variantBlingId: item.variantBlingId
                ? createCatalogPublicId('variant', item.variantBlingId)
                : null,
            name: item.name,
            originalPrice: item.originalPrice,
            promoPrice: item.promoPrice,
            isVariation: item.isVariation
        }))
    };
}

function emitCatalogProductUpdate(product) {
    const sanitizedProduct = sanitizeProductForCatalog(product);
    if (sanitizedProduct) io.emit('product_updated', { product: sanitizedProduct });
}

function mapStoreKey(depositNameOrId) {
    if (!depositNameOrId) return null;
    
    const input = String(depositNameOrId).toUpperCase().replace(/\s+/g, '');
    
    // 🛑 IGNORAR DEPOSITOS QUE NÃO SERÃO UTILIZADOS (Evita requisições inúteis e erro 429)
    if (input.includes("LOJINHAJACK")) {
        return null; 
    }
    
    // 📍 1. IBIÚNA
    if (input === "14887527822" || input.includes("IBIUNA") || input.includes("IBIÚNA")) {
        return "Ibiuna";
    }
    
    // 📍 2. COTIA
    if (input === "14887826948" || input.includes("COTIA")) {
        return "Cotia";
    }
    
    // 📍 3. SÃO ROQUE
    if (input === "8468004842" || input.includes("SAOROQUE") || input.includes("SÃOROQUE") || input.includes("GERAL")) {
        return "SaoRoque";
    }
    
    // Fallback de segurança: Caso o Bling crie um depósito novo no futuro
    console.warn(`⚠️ Depósito ID/Nome "${depositNameOrId}" não mapeado especificamente. Direcionando para SaoRoque por padrão.`);
    return "SaoRoque";
}

function mapCategory(productName) {
    const n = productName.toUpperCase();
    let cat = null, sub = null;

    if ((n.includes("TELA FRONTAL") || n.includes("FRONTAL")) && !n.includes("FLEX CÂMERA")) {
        cat = "Telas";
        if      (n.includes("IPHONE"))                                              sub = "Telas Iphone";
        else if (n.includes("SAMSUNG"))                                             sub = "Telas Samsung";
        else if (n.includes("MOTO") || n.includes("MOTOROLA"))                      sub = "Telas Motorola";
        else if (n.includes("XIAOMI") || n.includes("POCO") || n.includes("REDMI")) sub = "Telas Xiaomi";
        else if (n.includes("REALME"))                                              sub = "Telas Realme";
        else if (n.includes("INFINIX"))                                             sub = "Telas Infinix";
        else if (n.includes("ASUS") || n.includes("ZENFONE"))                       sub = "Telas Asus";
        else if (n.includes("LG"))                                                  sub = "Telas LG";
        else if (n.includes("OPPO"))                                                sub = "Telas Oppo";
    } else if (n.includes("BATERIA")) {
        cat = "Baterias";
        if      (n.includes("IPHONE"))                                              sub = "Baterias Iphone";
        else if (n.includes("SAMSUNG"))                                             sub = "Baterias Samsung";
        else if (n.includes("MOTO") || n.includes("MOTOROLA"))                      sub = "Baterias Motorola";
        else if (n.includes("XIAOMI") || n.includes("POCO") || n.includes("REDMI")) sub = "Baterias Xiaomi";
        else if (n.includes("REALME"))                                              sub = "Baterias Realme";
        else if (n.includes("INFINIX"))                                             sub = "Baterias Infinix";
        else if (n.includes("ASUS") || n.includes("ZENFONE"))                       sub = "Baterias Asus";
        else if (n.includes("LG"))                                                  sub = "Baterias LG";
    } else if (n.includes("PLACA DE CARGA")) {
        cat = "Placas de Carga";
        if      (n.includes("SAMSUNG"))                                             sub = "Placa de Carga Samsung";
        else if (n.includes("MOTO") || n.includes("MOTOROLA"))                      sub = "Placa de Carga Motorola";
        else if (n.includes("XIAOMI") || n.includes("POCO") || n.includes("REDMI")) sub = "Placa de Carga Xiaomi";
        else if (n.includes("REALME"))                                              sub = "Placa de Carga Realme";
        else if (n.includes("INFINIX"))                                             sub = "Placa de Carga Infinix";
        else if (n.includes("ASUS") || n.includes("ZENFONE"))                       sub = "Placa de Carga Asus";
        else if (n.includes("LG"))                                                  sub = "Placa de Carga LG";
    } else if (n.includes("CONECTOR DE CARGA") || n.includes("FLEX DE CARGA")) {
        cat = "Conector de Carga";
        if      (n.includes("SAMSUNG"))                                             sub = "Conector de Carga Samsung";
        else if (n.includes("MOTO") || n.includes("MOTOROLA"))                      sub = "Conector de Carga Motorola";
        else if (n.includes("XIAOMI") || n.includes("POCO") || n.includes("REDMI")) sub = "Conector de Carga Xiaomi";
        else if (n.includes("REALME"))                                              sub = "Conector de Carga Realme";
        else if (n.includes("INFINIX"))                                             sub = "Conector de Carga Infinix";
        else if (n.includes("ASUS") || n.includes("ZENFONE"))                       sub = "Conector de Carga Asus";
        else if (n.includes("LG"))                                                  sub = "Conector de Carga LG";
        else if (n.includes("IPHONE"))                                              sub = "Flex de Carga Iphone";
    } else if (n.includes("TAMPA")) {
        cat = "Tampas Traseiras";
        if      (n.includes("SAMSUNG"))                                             sub = "Tampa Traseira Samsung";
        else if (n.includes("MOTO") || n.includes("MOTOROLA"))                      sub = "Tampa Traseira Motorola";
        else if (n.includes("XIAOMI") || n.includes("POCO") || n.includes("REDMI")) sub = "Tampa Traseira Xiaomi";
        else if (n.includes("REALME"))                                              sub = "Tampa Traseira Realme";
        else if (n.includes("INFINIX"))                                             sub = "Tampa Traseira Infinix";
        else if (n.includes("ASUS") || n.includes("ZENFONE"))                       sub = "Tampa Traseira Asus";
        else if (n.includes("LG"))                                                  sub = "Tampa Traseira LG";
        else if (n.includes("IPHONE"))                                              sub = "Tampa Traseira Iphone";
    } else if (n.includes("CABO") || n.includes("CARREGADOR") || n.includes("FONTE") || n.includes("FONE DE OUVIDO") || n.includes("CAIXA DE SOM")) {
        cat = "Acessórios";
        if      (n.includes("FONTE CARREGADOR") || n.includes("FONTE")) sub = "Fontes";
        else if (n.includes("CARREGADOR"))                              sub = "Carregadores";
        else if (n.includes("CABO"))                                    sub = "Cabos";
        else if (n.includes("FONE DE OUVIDO"))                          sub = "Fones de Ouvido";
        else if (n.includes("CAIXA DE SOM"))                            sub = "Caixa de som";
    }
    return { cat, sub };
}

// ============================================================
// TOKEN DO BLING
// ============================================================

async function getValidAccessToken() {
    const tokenData = await BlingToken.findOne();
    if (!tokenData?.access_token) {
        throw new Error("Sem credenciais Bling no banco. É necessário refazer a autenticação.");
    }

    if (!tokenData.expires_at || new Date(Date.now() + 60000) > tokenData.expires_at) {
        console.log("🔄 Token Bling expirado. Tentando renovar...");
        try {
            const credentials = Buffer.from(
                `${process.env.BLING_CLIENT_ID}:${process.env.BLING_CLIENT_SECRET}`
            ).toString('base64');
            
            // Usando axios diretamente aqui para evitar o retry infinito de blingRequest em erros 400
            const res = await axios({
                method: 'POST',
                url: 'https://api.bling.com.br/v3/oauth/token',
                data: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokenData.refresh_token }),
                headers: { 'Authorization': `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' }
            });
            
            const { access_token, refresh_token, expires_in } = res.data;
            tokenData.access_token  = access_token;
            tokenData.refresh_token = refresh_token;
            tokenData.expires_at    = new Date(Date.now() + expires_in * 1000);
            await tokenData.save();
            console.log("✅ Token Bling renovado com sucesso!");
            
            return access_token;
            
        } catch (err) {
            const errorType = err.response?.data?.error || err.response?.data?.error?.type;
            if (errorType === 'invalid_grant') {
                console.error("🚨 [ERRO CRÍTICO] O Refresh Token foi invalidado pelo Bling ('invalid_grant').");
                console.error("👉 AÇÃO: Acesse a rota /auth/bling no navegador para autorizar a loja novamente.");
                await BlingToken.deleteMany({}); // Limpa o token morto para forçar um novo login limpo
                throw new Error("TOKEN_EXPIRADO"); // Lança erro específico para o frontend
            }
            throw err;
        }
    }
    return tokenData.access_token;
}

// ============================================================
// ESTOQUE POR DEPÓSITO
// ============================================================

async function fetchStockForChunk(productIds, depositosAtivos, accessToken) {
    const estoqueMap = {};
    const tasks = depositosAtivos
        .filter(dep => mapStoreKey(dep.descricao))
        .map(dep => async () => {
            const storeKey = mapStoreKey(dep.descricao);
            const query    = productIds.map(id => `idsProdutos[]=${id}`).join('&');
            try {
                const res = await blingRequest({
                    method: 'GET',
                    url: `https://api.bling.com.br/v3/estoques/saldos/${dep.id}?${query}&filtroSaldoEstoque=1`,
                    headers: { 'Authorization': `Bearer ${accessToken}` }
                });
                (res.data.data || []).forEach(item => {
                    if (!item.produto?.id) return;
                    const prodId = String(item.produto.id);
                    if (!estoqueMap[prodId]) estoqueMap[prodId] = { SaoRoque: 0, Cotia: 0, Ibiuna: 0 };
                    estoqueMap[prodId][storeKey] += Number(item.saldoFisicoTotal || 0);
                });
            } catch { /* depósito vazio — ignora */ }
        });
    await runInBatches(tasks, MAX_CONCURRENT);
    return estoqueMap;
}

// ============================================================
// SINCRONIZAÇÃO COMPLETA
// ============================================================

let isSyncing = false;

async function syncProductsFromBling() {
    if (isSyncing) {
        console.log("⚠️  Sync já em andamento. Ignorada.");
        return;
    }
    isSyncing = true;
    console.log("\n==================================================");
    console.log("🔄 [SYNC COMPLETA] Iniciando Sincronização em Lotes...");
    console.log("==================================================\n");

    try {
        let accessToken = await getValidAccessToken();

        let pagina = 1;
        let productsFromBling = [];
        
        console.log("📡 [ETAPA 1/6] Buscando lista de produtos (Paginação)...");
        while (true) {
            try {
                // Valida o token a cada página para syncs muito demoradas
                accessToken = await getValidAccessToken(); 
                
                const res = await blingRequest({
                    method: 'GET',
                    url: `https://api.bling.com.br/v3/produtos?limite=100&pagina=${pagina}&criterio=1&tipo=P`,
                    headers: { 'Authorization': `Bearer ${accessToken}` }
                });
                
                const page = res.data.data || [];
                if (page.length === 0) break;
                
                productsFromBling = productsFromBling.concat(page);
                console.log(`📑 Página ${pagina} baixada → ${page.length} itens. Acumulado: ${productsFromBling.length}`);
                pagina++;
                await sleep(500); // Respiro obrigatório para a API
            } catch (err) {
                console.error(`❌ Erro ao baixar página ${pagina}. Interrompendo busca.`, err.message);
                break;
            }
        }

        if (productsFromBling.length === 0) {
            console.log("ℹ️ Nenhum produto retornado pelo Bling.");
            return;
        }
        console.log(`✅ [ETAPA 1 CONCLUÍDA] Total bruto: ${productsFromBling.length} produtos.\n`);

        console.log("📡 [ETAPA 2/6] Buscando Depósitos Ativos...");
        accessToken = await getValidAccessToken();
        const resDepositos = await blingRequest({
            method: 'GET',
            url: 'https://api.bling.com.br/v3/depositos?situacao=1&limite=100',
            headers: { 'Authorization': `Bearer ${accessToken}` }
        });
        const depositosAtivos = resDepositos.data.data || [];
        console.log(`🏠 ${depositosAtivos.length} depósitos encontrados.\n`);

        console.log("📡 [ETAPA 3/6] Processando Estoque Simples em Lotes...");
        const produtosSimples = productsFromBling.filter(p => p.formato !== 'V');
        const estoqueMapSimples = {};
        const CHUNK_SIZE = 50; 
        
        const totalChunks = Math.ceil(produtosSimples.length / CHUNK_SIZE);
        for (let i = 0; i < produtosSimples.length; i += CHUNK_SIZE) {
            const chunkId = Math.floor(i / CHUNK_SIZE) + 1;
            console.log(`   ⏳ Lote de estoque ${chunkId}/${totalChunks}...`);
            
            accessToken = await getValidAccessToken(); // Validação contínua
            const chunk = produtosSimples.slice(i, i + CHUNK_SIZE);
            Object.assign(estoqueMapSimples, await fetchStockForChunk(chunk.map(p => p.id), depositosAtivos, accessToken));
            await sleep(800); 
        }
        console.log("✅ [ETAPA 3 CONCLUÍDA]\n");

        console.log("📡 [ETAPA 4/6] Processando Variações e Montando Payload (Mais demorado)...");
        const operations          = [];
        const ignoredProducts     = [];
        const idsBlingProcessados = [];
        const activePromotions = await Promotion.find({
            status: 'ativa',
            startDate: { $lte: new Date() },
            endDate: { $gte: new Date() }
        }).lean();
        const activeVariationOriginalPrices = new Map();
        activePromotions.forEach(promo => {
            (promo.items || []).forEach(item => {
                if (item.isVariation && item.variantBlingId && Number.isFinite(Number(item.originalPrice))) {
                    activeVariationOriginalPrices.set(String(item.variantBlingId), Number(item.originalPrice));
                }
            });
        });
        
        let processadosCounter = 0;

        for (const p of productsFromBling) {
            if (p.variacao?.produtoPai) continue; 

            processadosCounter++;
            if (processadosCounter % 100 === 0) {
                console.log(`   ⚙️ Analisando estrutura... ${processadosCounter}/${productsFromBling.length}`);
            }

            accessToken = await getValidAccessToken(); 
            const currentBlingId = String(p.id);
            const { cat: finalCat, sub: finalSub } = mapCategory(p.nome);
            
            if (!finalCat || !finalSub) {
                ignoredProducts.push({ nome: p.nome, motivo: "Categoria não mapeada" });
                continue;
            }

            idsBlingProcessados.push(currentBlingId);
            const skuFinal = String(p.codigo || "").trim();

            if (p.formato === 'V') {
                let variationsMapped     = [];
                let totalStockByStorePai = { SaoRoque: 0, Cotia: 0, Ibiuna: 0 };
                let erroVariacao         = false;

                try {
                    const resVar = await blingRequest({
                        method: 'GET',
                        url: `https://api.bling.com.br/v3/produtos/variacoes/${p.id}`,
                        headers: { 'Authorization': `Bearer ${accessToken}` }
                    });
                    const filhos = resVar.data.data?.variacoes || [];
                    if (filhos.length > 0) {
                        const estoqueFilhosMap = await fetchStockForChunk(filhos.map(f => f.id), depositosAtivos, accessToken);
                        filhos.forEach(f => {
                            const fId        = String(f.id);
                            const itemStocks = estoqueFilhosMap[fId] || { SaoRoque: 0, Cotia: 0, Ibiuna: 0 };
                            totalStockByStorePai.SaoRoque += itemStocks.SaoRoque;
                            totalStockByStorePai.Cotia    += itemStocks.Cotia;
                            totalStockByStorePai.Ibiuna   += itemStocks.Ibiuna;

                            let tipoVariacao = "Opção", valorVariacao = f.variacao?.nome || "Padrão";
                            if (f.variacao?.nome?.includes(":")) {
                                const [tRaw, vRaw] = f.variacao.nome.split(":");
                                tipoVariacao  = tRaw.trim().charAt(0).toUpperCase() + tRaw.trim().slice(1).toLowerCase();
                                valorVariacao = vRaw.trim().charAt(0).toUpperCase() + vRaw.trim().slice(1).toLowerCase();
                            }

                            variationsMapped.push({
                                blingId: fId,
                                sku:     String(f.codigo || "").trim() || `FILHO-${fId}`,
                                name:    f.nome,
                                price:   activeVariationOriginalPrices.has(fId)
                                    ? activeVariationOriginalPrices.get(fId)
                                    : (parseFloat(f.preco) || 0),
                                stock_by_store: itemStocks,
                                type:    tipoVariacao,
                                value:   valorVariacao
                            });
                        });
                    }
                } catch (err) {
                    erroVariacao = true;
                    console.warn(`⚠️ Erro ao buscar filhos do produto: "${p.nome}".`);
                }

                const updateFields = {
                    blingId: currentBlingId, sku: skuFinal || `PAI-${currentBlingId}`,
                    price: parseFloat(p.preco) || 0, category: finalCat, subcategory: finalSub,
                    hasVariations: true, updatedAt: new Date()
                };
                if (!erroVariacao) {
                    updateFields.variations     = variationsMapped;
                    updateFields.stock_by_store = totalStockByStorePai;
                }
                operations.push({ updateOne: {
                    filter: { blingId: currentBlingId },
                    update: {
                        $set: updateFields,$unset: { image: "", stock: "" },
                        $setOnInsert: { name: p.nome, createdAt: new Date(), attributes: {} }
                    },
                    upsert: true
                }});

            } else {
                const itemStocks = estoqueMapSimples[currentBlingId] || { SaoRoque: 0, Cotia: 0, Ibiuna: 0 };
                operations.push({ updateOne: {
                    filter: { blingId: currentBlingId },
                    update: {
                        $set: {
                            blingId: currentBlingId, sku: skuFinal || `SIMPLE-${currentBlingId}`,
                            price: parseFloat(p.preco) || 0, stock_by_store: itemStocks,
                            category: finalCat, subcategory: finalSub,
                            hasVariations: false, variations: [], updatedAt: new Date()
                        },
                        $unset: { image: "", stock: "" },
                        $setOnInsert: { name: p.nome, createdAt: new Date(), attributes: {} }
                    },
                    upsert: true
                }});
            }
        }
        console.log(`✅ [ETAPA 4 CONCLUÍDA]\n`);

        console.log("📡 [ETAPA 5/6] Gravando Lote Final no MongoDB...");
        if (operations.length > 0) {
            const result = await Product.bulkWrite(operations);
            console.log(`\n--- 📊 RELATÓRIO FINAL ---`);
            console.log(`📦 Operações processadas: ${operations.length}`);
            console.log(`✨ Novos produtos:        ${result.upsertedCount}`);
            console.log(`🔄 Atualizados:           ${result.modifiedCount}`);
            console.log(`⚠️  Ignorados (sem cat):  ${ignoredProducts.length}`);
            console.log(`--------------------------\n`);
        }

        console.log("📡 [ETAPA 6/6] Limpeza de produtos órfãos...");
        if (idsBlingProcessados.length > 0) {
            const limpeza = await Product.deleteMany({ blingId: { $not: { $in: idsBlingProcessados } } });
            console.log(`♻️ Auto-Clean: ${limpeza.deletedCount} produtos antigos removidos.`);
        }

    } catch (error) {
        console.error("❌ ERRO FATAL NA SYNC:", error.message);
        throw error; // Lança o erro para a rota capturar e enviar ao Frontend
    } finally {
        isSyncing = false;
        console.log("\n🔓 Sync completa finalizada.\n");
    }
}

// ============================================================
// CRON DIÁRIO — 03:00 backup de consistência
// ============================================================

cron.schedule('0 3 * * *', () => {
    console.log("⏰ [CRON 03:00] Iniciando sync completa de backup...");
    syncProductsFromBling();
}, { timezone: "America/Sao_Paulo" });

console.log("✅ Cron de backup diário agendado para as 03:00 (America/Sao_Paulo).");

function getPromotionStatusForDates(startDate, endDate, now = new Date()) {
    const startTime = new Date(startDate).getTime();
    const endTime = new Date(endDate).getTime();
    const nowTime = now.getTime();

    if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) {
        throw new Error("Datas de vigência da promoção inválidas.");
    }
    if (endTime < nowTime) return 'finalizada';
    if (startTime <= nowTime && endTime >= nowTime) return 'ativa';
    return 'agendada';
}

async function activateDuePromotions(now) {
    const result = await Promotion.updateMany({
        status: { $nin: ['cancelada', 'finalizada'] },
        startDate: { $lte: now },
        endDate: { $gte: now }
    }, { $set: { status: 'ativa' } });

    if (result.modifiedCount > 0 && typeof global.io !== 'undefined') {
        global.io.emit('promotions_updated', { status: 'ativa', count: result.modifiedCount });
    }

    return result.modifiedCount;
}

// Finaliza promoções expiradas e restaura os preços originais das variações.
cron.schedule('* * * * *', async () => {
    try {
        const now = new Date();
        await activateDuePromotions(now);
        const expired = await Promotion.find({
            status: { $nin: ['cancelada', 'finalizada'] },
            endDate: { $lt: now }
        });

        for (const promo of expired) {
            promo.status = 'finalizada';
            await promo.save();
            await restorePromotionPrices(promo);
        }

        if (expired.length > 0 && typeof global.io !== 'undefined') {
            global.io.emit('promotions_updated', { status: 'finalizada', count: expired.length });
        }
    } catch (error) {
        console.error('❌ Erro ao finalizar promoções expiradas:', error.message);
    }
}, { timezone: "America/Sao_Paulo" });

// ============================================================
// WEBHOOKS — CORREÇÃO 3 & 4: busca em duas etapas (Pai → Filho)
// ============================================================

/**
 * Busca inteligente de produto:
 *   1ª tentativa — nível pai (blingId ou sku no documento raiz)
 *   2ª tentativa — nível filho (blingId ou sku dentro do array variations)
 *
 * Retorna { produto, isVariation, varIdx }
 *   isVariation = true  → o match foi em uma variação
 *   varIdx              → índice da variação no array (quando isVariation)
 */
async function findProductByIdOrSku(blingId, sku) {
    // ── Tentativa 1: produto pai ──────────────────────────────
    if (blingId) {
        const p = await Product.findOne({ blingId });
        if (p) return { produto: p, isVariation: false, varIdx: -1 };
    }
    if (sku) {
        const p = await Product.findOne({ sku });
        if (p) return { produto: p, isVariation: false, varIdx: -1 };
    }

    // ── Tentativa 2: variação filha ───────────────────────────
    if (blingId) {
        const p = await Product.findOne({ 'variations.blingId': blingId });
        if (p) {
            const varIdx = p.variations.findIndex(v => v.blingId === blingId);
            return { produto: p, isVariation: true, varIdx };
        }
    }
    if (sku) {
        const p = await Product.findOne({ 'variations.sku': sku });
        if (p) {
            const varIdx = p.variations.findIndex(v => v.sku === sku);
            return { produto: p, isVariation: true, varIdx };
        }
    }

    return { produto: null, isVariation: false, varIdx: -1 };
}

// ============================================================
// WEBHOOKS — Processamento com Sistema de Auditoria de Erros
// ============================================================

async function processStockWebhook(data) {
    try {
        console.log("🔍 [AUDITORIA ESTOQUE] Iniciando processamento do Payload...");
        console.log("📦 Dados brutos estruturados para o banco:", JSON.stringify(data, null, 2));

        const blingId  = data?.produto?.id     ? String(data.produto.id) : null;
        const sku      = data?.produto?.codigo || null;
        const depName  = data?.deposito?.descricao || "";
        const saldo    = Number(data?.saldoFisicoTotal ?? 0);
        
        // Mapeia usando a nova função com IDs definidos
        const storeKey = mapStoreKey(depName);

        console.log(`📊 Identificadores extraídos -> blingId: ${blingId} | SKU: ${sku} | Depósito Bling: "${depName}" -> Mapeado como: "${storeKey}" | Saldo: ${saldo}`);

        if (!storeKey) {
            console.warn(`⚠️  [Webhook/Estoque] Depósito "${depName}" NÃO foi mapeado para nenhuma loja. Abortando atualização.`);
            return;
        }

        if (!blingId && !sku) {
            console.error("❌ [Webhook/Estoque] O Payload não contém identificadores válidos. Abortando.");
            return;
        }

        // 🎯 NOVA QUERY INTELIGENTE: Busca na raiz ou dentro da array de variações
        let query = {};
        if (blingId) {
            query = { $or: [ { blingId: blingId }, { "variations.blingId": blingId } ] };
        } else if (sku) {
            query = { $or: [ { sku: sku }, { "variations.sku": sku } ] };
        }

        console.log("🗄️  Buscando produto no MongoDB com a query adaptada:", JSON.stringify(query));
        let produto = await Product.findOne(query);
        
        // ⏳ ESTRATÉGIA DE RETENTATIVA (RETRY LOGIC PARA CONDIÇÃO DE CORRIDA)
        if (!produto) {
            console.log(`⏳ [ESTOQUE CORRIDA] Identificador ${blingId || sku} não achado de primeira. Aguardando 2 segundos para o produto ser cadastrado...`);
            await new Promise(resolve => setTimeout(resolve, 2000)); // Espera 2 segundos
            
            console.log("🗄️  [RETRY] Buscando produto novamente no MongoDB...");
            produto = await Product.findOne(query);
        }

        if (!produto) {
            console.error(`❌ [Webhook/Estoque] Produto/Variação com Identificador ${blingId || sku} NÃO foi encontrado no MongoDB após retentativa!`);
            return;
        }

        console.log(`✅ Produto localizado no banco: "${produto.name}" (Possui Variações: ${produto.hasVariations})`);

        let isVariation = false;
        let variantBlingId = null;
        let updatedStockByStore = null;

        // Se o produto localizado trabalha com variações
        if (produto.hasVariations && produto.variations?.length > 0) {
            console.log(`🧬 Procurando variação com ID correspondente a: "${blingId}"`);
            
            // Procura o índice correto da variação filha que disparou o evento
            const varIdx = produto.variations.findIndex(v =>
                String(v.blingId) === blingId || (sku && v.sku === sku)
            );

            if (varIdx !== -1) {
                console.log(`📌 Variação "${produto.variations[varIdx].name}" encontrada no índice [${varIdx}].`);
                
                // Inicializa o objeto de estoque da variação caso não exista por segurança
                if (!produto.variations[varIdx].stock_by_store) {
                    produto.variations[varIdx].stock_by_store = { SaoRoque: 0, Cotia: 0, Ibiuna: 0 };
                }
                
                // Atualiza o estoque isolado da variação na loja correspondente
                produto.variations[varIdx].stock_by_store[storeKey] = saldo;
                
                // Guarda os dados para enviar no socket depois do .save()
                isVariation = true;
                variantBlingId = produto.variations[varIdx].blingId || null;
                updatedStockByStore = produto.variations[varIdx].stock_by_store;

                console.log(`✅ Estoque da variação atualizado em ${storeKey} para: ${saldo}`);
            } else {
                console.warn(`⚠️  [Webhook/Estoque] Variação com o ID/SKU informado não bate com nenhuma cadastrada.`);
            }

            // Recalcula o estoque total do produto Pai somando as suas variações filhas
            const totalSR = produto.variations.reduce((a, v) => a + (v.stock_by_store?.SaoRoque ?? 0), 0);
            const totalCO = produto.variations.reduce((a, v) => a + (v.stock_by_store?.Cotia    ?? 0), 0);
            const totalIB = produto.variations.reduce((a, v) => a + (v.stock_by_store?.Ibiuna   ?? 0), 0);

            produto.stock_by_store = { SaoRoque: totalSR, Cotia: totalCO, Ibiuna: totalIB };
            produto.markModified('variations');
        } else {
            // Caso seja um produto simples (sem variações)
            console.log(`📦 Produto Simples. Atualizando estoque da loja ${storeKey} para: ${saldo}`);
            produto.stock_by_store[storeKey] = saldo;
            
            // Guarda os dados para enviar no socket depois do .save()
            isVariation = false;
            updatedStockByStore = produto.stock_by_store;
        }

        produto.updatedAt = new Date();
        await produto.save();
        console.log(`🎉 [SUCESSO ESTOQUE] Banco updated com sucesso para o produto: "${produto.name}"!\n`);
        
        // 🔥 EMISSÃO DO SOCKET CORRIGIDA: Usa a variável certa para cada tipo de produto
        const ioInstance = typeof io !== 'undefined' ? io : (typeof global.io !== 'undefined' ? global.io : null);
        if (ioInstance && updatedStockByStore) {
            ioInstance.emit("product_stock_updated", {
                productId: createCatalogPublicId('product', produto._id),
                isVariation,
                variantId: isVariation && variantBlingId
                    ? createCatalogPublicId('variant', variantBlingId)
                    : null,
                storeKey,
                stock: updatedStockByStore[storeKey] ?? 0
            });
            console.log(`⚡ [SOCKET] Evento de real-time enviado! (Variação: ${isVariation})`);
        }

    } catch (err) {
        console.error("🚨 [ERRO CRÍTICO ESTOQUE] Falha ao processar ou salvar no MongoDB:", err.stack);
    }
}

// ============================================================
// HELPER: Extração Robusta de Atributos do Bling / Nome
// ============================================================
function extractVariationDetails(data, nomeProduto) {
    let tipoVariacao = "Variação";
    let valorVariacao = "Padrão";
    let nomePaiAproximado = nomeProduto;

    // 1. Extração via estrutura nativa da API v3 do Bling (ex: data.variacao.nome = "Modelo:Tipo-C / Tipo-C")
    if (data?.variacao?.nome && data.variacao.nome.includes(":")) {
        const atributos = data.variacao.nome.split(";");
        const tipos = [];
        const valores = [];

        atributos.forEach(attr => {
            const partes = attr.split(":");
            if (partes.length >= 2) {
                tipos.push(partes[0].trim());
                valores.push(partes.slice(1).join(":").trim());
            }
        });

        if (tipos.length > 0) tipoVariacao = tipos.join(" / ");
        if (valores.length > 0) valorVariacao = valores.join(" / ");
    }

    // 2. Extração e limpeza via Nomenclatura do Produto (ex: "Cabo Turbo Modelo:Tipo-C / Tipo-C")
    if (nomeProduto && nomeProduto.includes(":")) {
        const partes = nomeProduto.split(":");
        const antesDoisPontos = partes[0].trim(); // "Cabo Turbo Modelo"
        const depoisDoisPontos = partes.slice(1).join(":").replace(/\)$/, "").trim(); // "Tipo-C / Tipo-C"

        // Separa a última palavra antes do ":" para ser o Tipo (ex: "Modelo")
        const palavrasAntes = antesDoisPontos.split(/\s+/);
        const tipoExtraido = palavrasAntes.pop(); // Remove "Modelo"
        const paiExtraido = palavrasAntes.join(" ").trim(); // Sobra "Cabo Turbo"

        if (paiExtraido) {
            nomePaiAproximado = paiExtraido;
        } else {
            nomePaiAproximado = antesDoisPontos;
        }

        // Se o Bling não enviou data.variacao.nome, usa os dados do texto
        if (tipoVariacao === "Variação" && tipoExtraido) {
            tipoVariacao = tipoExtraido;
        }
        if (valorVariacao === "Padrão" && depoisDoisPontos) {
            valorVariacao = depoisDoisPontos;
        }
    }

    // Formatação: Primeira letra maiúscula
    if (tipoVariacao && tipoVariacao.length > 0) {
        tipoVariacao = tipoVariacao.charAt(0).toUpperCase() + tipoVariacao.slice(1);
    }

    return { tipoVariacao, valorVariacao, nomePaiAproximado };
}

async function processProductWebhook(data) {
    try {
        console.log("🔍 [AUDITORIA PRODUTO] Iniciando processamento do Payload de cadastro/alteração...");
        const blingId = data?.id ? String(data.id) : null;
        
        if (!blingId) {
            console.error("❌ [Webhook/Produto] Payload não contém o campo 'id'. Abortando.");
            return;
        }

        const nomeProduto = data.nome || "";
        const idPaiBling = data.idProdutoPai ? String(data.idProdutoPai) : "0";
        const situacao = data.situacao || "A"; // 'A' = Ativo, 'E' = Excluído, 'I' = Inativo

        // ============================================================
        // 🎯 GATILHO DE EXCLUSÃO/INATIVAÇÃO VIA SITUAÇÃO ("E" ou "I")
        // ============================================================
        if (situacao === "E" || situacao === "I") {
            console.log(`⚠️  [SITUAÇÃO DE EXCLUSÃO DETECTADA] Produto ID ${blingId} está com situação "${situacao}".`);
            
            if (idPaiBling !== "0" && idPaiBling !== "null" && idPaiBling !== undefined) {
                console.log(`🧬 Removendo variação filha ID ${blingId} do produto Pai ID ${idPaiBling}...`);
                await Product.updateOne(
                    { blingId: idPaiBling },
                    { $pull: { variations: { blingId: blingId } }, $set: { updatedAt: new Date() } }
                );
                await Product.findOneAndDelete({ blingId: blingId });
                console.log(`🗑️ [SUCESSO] Variação filha limpa do catálogo.`);
                
                if (typeof io !== 'undefined') {
                    const paiCompleto = await Product.findOne({ blingId: idPaiBling });
                    if (paiCompleto) {
                        emitCatalogProductUpdate(paiCompleto);
                    }
                }
            } else {
                const deletado = await Product.findOneAndDelete({ blingId: blingId });
                if (deletado) {
                    console.log(`🗑️ [SUCESSO] Produto principal/simples "${deletado.name}" removido do MongoDB.`);
                    if (typeof io !== 'undefined') {
                        io.emit('product_deleted', {
                            productId: createCatalogPublicId('product', deletado._id)
                        });
                        console.log("⚡ [SOCKET] Evento product_deleted enviado para o catálogo.");
                    }
                }
            }
            return; 
        }

        // ============================================================
        // 🧬 CENÁRIO A: O PRODUTO RECEBIDO É UMA VARIAÇÃO ATIVA (FILHO)
        // ============================================================
        if (idPaiBling !== "0" && idPaiBling !== "null" && idPaiBling !== undefined) {
            console.log(`🧬 [FILHO DETECTADO] ID ${blingId} ("${nomeProduto}") é filho do Pai Bling ID: ${idPaiBling}`);

            const { tipoVariacao, valorVariacao, nomePaiAproximado } = extractVariationDetails(data, nomeProduto);
            console.log(`📌 Variação processada: Tipo: "${tipoVariacao}" | Valor: "${valorVariacao}" | Pai: "${nomePaiAproximado}"`);

            // 🎯 1. GARANTE QUE O PAI EXISTE
            await Product.findOneAndUpdate(
                { blingId: String(idPaiBling) },
                { 
                    $set: { hasVariations: true, updatedAt: new Date() },
                    $setOnInsert: {
                        name: nomePaiAproximado,
                        category: mapCategory(nomeProduto)?.cat || "Geral",
                        subcategory: mapCategory(nomeProduto)?.sub || "",
                        stock_by_store: { SaoRoque: 0, Cotia: 0, Ibiuna: 0 },
                        variations: [],
                        price: !isNaN(parseFloat(data.preco)) ? parseFloat(data.preco) : 0
                    }
                },
                { new: true, upsert: true }
            );

            // 🛡️ VERIFICA SE A VARIAÇÃO ESTÁ EM PROMOÇÃO ATIVA
            const promoAtivaVar = await Promotion.findOne({
                status: 'ativa',
                'items.variantBlingId': String(blingId)
            });

            const updateVarFields = {
                "variations.$.name": nomeProduto,
                "variations.$.sku": data.codigo ? String(data.codigo).trim() : "",
                "variations.$.type": tipoVariacao,
                "variations.$.value": valorVariacao
            };

            if (!promoAtivaVar) {
                updateVarFields["variations.$.price"] = !isNaN(parseFloat(data.preco)) ? parseFloat(data.preco) : 0;
            } else {
                console.log(`🛡️ [PROMOÇÃO ATIVA] Preço da variação "${nomeProduto}" preservado durante o webhook.`);
            }

            // 🎯 2. ATUALIZA A VARIAÇÃO PRESERVANDO O PREÇO SE ESTIVER EM PROMOÇÃO
            const updateVarResult = await Product.updateOne(
                { blingId: String(idPaiBling), "variations.blingId": String(blingId) },
                { $set: updateVarFields }
            );

            // 🎯 3. SE FOR UMA VARIAÇÃO NOVA QUE AINDA NÃO EXISTIA
            if (updateVarResult.matchedCount === 0) {
                const objetoVariacaoNova = {
                    blingId: String(blingId),
                    sku: data.codigo ? String(data.codigo).trim() : "",
                    name: nomeProduto,
                    price: !isNaN(parseFloat(data.preco)) ? parseFloat(data.preco) : 0,
                    stock_by_store: { SaoRoque: 0, Cotia: 0, Ibiuna: 0 },
                    type: tipoVariacao,
                    value: valorVariacao
                };

                await Product.updateOne(
                    { blingId: String(idPaiBling) },
                    { $push: { variations: objetoVariacaoNova } }
                );
                console.log(`➕ NOVA Variação "${nomeProduto}" [${tipoVariacao}: ${valorVariacao}] adicionada.`);
            } else {
                console.log(`📝 Variação "${nomeProduto}" [${tipoVariacao}: ${valorVariacao}] atualizada.`);
            }

            if (typeof io !== 'undefined') {
                const paiCompleto = await Product.findOne({ blingId: String(idPaiBling) }).lean();
                if (paiCompleto) {
                    emitCatalogProductUpdate(paiCompleto);
                    console.log(`⚡ [SOCKET] Enviado catálogo com ${paiCompleto.variations?.length} variações ativas.`);
                }
            }
            return;
        }

        // ============================================================
        // 📦 CENÁRIO B: PRODUTO SIMPLES OU PRODUTO PAI ATIVO (RAIZ)
        // ============================================================
        const categoriaMapeada = mapCategory(nomeProduto); 

        if (!categoriaMapeada || !categoriaMapeada.cat) {
            console.warn(`🚫 [PRODUTO IGNORADO] "${nomeProduto}" não corresponde a nenhuma categoria válida.`);
            return;
        }

        const updateFields = {
            name: nomeProduto,
            category: categoriaMapeada.cat,
            subcategory: categoriaMapeada.sub || "",
            updatedAt: new Date()
        };

        if (data.codigo) updateFields.sku = String(data.codigo).trim();

        // VERIFICA SE O PRODUTO SIMPLES/PAI ESTÁ EM PROMOÇÃO ATIVA
        const promoAtivaProduto = await Promotion.findOne({
            status: 'ativa',
            $or: [
                { 'items.blingId': String(blingId) },
                { 'items.productId': String(data._id || '') }
            ]
        });

        if (!promoAtivaProduto) {
            if (!isNaN(parseFloat(data.preco))) updateFields.price = parseFloat(data.preco);
        } else {
            console.log(`🛡️ [PROMOÇÃO ATIVA] Preço do produto "${nomeProduto}" preservado durante o webhook.`);
        }

        if (data.formato === "V") updateFields.hasVariations = true;

        // 🎯 1. ATUALIZAÇÃO ATÔMICA DO PAI
        let produtoAtualizado = await Product.findOneAndUpdate(
            { blingId },
            { 
                $set: updateFields,
                $setOnInsert: {
                    stock_by_store: { SaoRoque: 0, Cotia: 0, Ibiuna: 0 },
                    variations: []
                }
            },
            { new: true, upsert: true }
        );

        // O preço do produto pai não é propagado para as variações.
        // Cada variação mantém seu próprio preço original no MongoDB.

        // 🎯 2. SINCRONIA E LIMPEZA DE ÓRFÃOS ATÔMICA
        if (produtoAtualizado.hasVariations && data.variacoes && Array.isArray(data.variacoes)) {
            const idsVariacoesNoBling = data.variacoes.map(v => String(v.id));
            
            await Product.updateOne(
                { blingId },
                { $pull: { variations: { blingId: { $nin: idsVariacoesNoBling } } } }
            );
        }
        
        console.log(`🎉 [SUCESSO] Produto principal "${produtoAtualizado.name}" sincronizado com sucesso!\n`);
        
        if (typeof io !== 'undefined') {
            const produtoCompleto = await Product.findOne({ blingId }).lean();
            if (produtoCompleto) {
                if (produtoCompleto.hasVariations) {
                    console.log(`🧬 Enviando estrutura de variações ativa para o catálogo: "${produtoCompleto.name}" (Variações atuais: ${produtoCompleto.variations?.length})`);
                } else {
                    console.log(`📦 Enviando produto simples com estoque consolidado: "${produtoCompleto.name}"`);
                }
                emitCatalogProductUpdate(produtoCompleto);
                console.log("⚡ [SOCKET] Evento product_updated enviado com dados consolidados!");
            }
        }

    } catch (err) {
        console.error("🚨 [ERRO CRÍTICO PRODUTO] Falha ao cadastrar/atualizar produto:", err.stack);
    }
}

async function processProductDeleteWebhook(blingId) {
    try {
        if (!blingId) return;
        const idString = String(blingId);

        console.log(`🔍 [AUDITORIA EXCLUSÃO] Tentando remover identificador do Bling: ${idString}`);

        const paiComVariacao = await Product.findOne({ "variations.blingId": idString });
        const produtoPaiDeletado = await Product.findOneAndDelete({ blingId: idString });

        if (produtoPaiDeletado) {
            console.log(`🗑️ [SUCESSO EXCLUSÃO] O produto principal "${produtoPaiDeletado.name}" foi removido do MongoDB.`);
            if (paiComVariacao) {
                paiComVariacao.variations = paiComVariacao.variations.filter(
                    variation => String(variation.blingId) !== idString
                );
                paiComVariacao.stock_by_store = {
                    SaoRoque: paiComVariacao.variations.reduce((total, variation) => total + (variation.stock_by_store?.SaoRoque ?? 0), 0),
                    Cotia: paiComVariacao.variations.reduce((total, variation) => total + (variation.stock_by_store?.Cotia ?? 0), 0),
                    Ibiuna: paiComVariacao.variations.reduce((total, variation) => total + (variation.stock_by_store?.Ibiuna ?? 0), 0)
                };
                paiComVariacao.updatedAt = new Date();
                await paiComVariacao.save();
                if (typeof io !== 'undefined') emitCatalogProductUpdate(paiComVariacao);
            }
            if (typeof io !== 'undefined') {
                io.emit('product_deleted', {
                    productId: createCatalogPublicId('product', produtoPaiDeletado._id)
                });
            }
            return;
        }

        // 🎯 Deleção atômica e veloz para variações filhas
        const paiDaVariacao = await Product.findOneAndUpdate(
            { "variations.blingId": idString },
            { 
                $pull: { variations: { blingId: idString } },
                $set: { updatedAt: new Date() }
            },
            { new: true } // Já devolve o pai atualizado sem a variação excluída
        );

        if (paiDaVariacao) {
            console.log(`🗑️ [SUCESSO EXCLUSÃO] Variação filha removida com sucesso de "${paiDaVariacao.name}".`);
            if (typeof io !== 'undefined') emitCatalogProductUpdate(paiDaVariacao);
            return;
        }

        console.log(`⚠️  [Webhook/Exclusão] O ID ${idString} não existia no banco de dados.`);

    } catch (err) {
        console.error("🚨 [ERRO CRÍTICO EXCLUSÃO] Falha ao deletar produto do banco:", err.stack);
    }
}

// ============================================================
// MIDDLEWARES
// ============================================================

app.use(cors({
    origin: allowedOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], 
    allowedHeaders: ['Content-Type', 'Authorization'] 
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

const verifyToken = (req, res, next) => {
    const token = req.headers['authorization'];
    if (!token) return res.status(403).json({ message: "Token não fornecido." });
    try {
        const decoded = jwt.verify(token.split(' ')[1] || token, process.env.JWT_SECRET);
        req.user = decoded;
        next();
    } catch {
        return res.status(401).json({ message: "Sessão inválida." });
    }
};

const verifyCronSecret = (req, res, next) => {
    const expectedSecret = process.env.CRON_SYNC_SECRET;
    if (!expectedSecret) {
        console.error("CRON_SYNC_SECRET não configurado; endpoint de sincronização desabilitado.");
        return res.status(503).json({ message: "Sincronização automática indisponível." });
    }

    const providedSecret = req.get('x-cron-secret');
    if (typeof providedSecret !== 'string') {
        return res.status(401).json({ message: "Não autorizado." });
    }

    const expectedBuffer = Buffer.from(expectedSecret);
    const providedBuffer = Buffer.from(providedSecret);
    if (expectedBuffer.length !== providedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, providedBuffer)) {
        return res.status(401).json({ message: "Não autorizado." });
    }

    next();
};

// ============================================================
// ROTAS DE CRON E TRIGGER MANUAL
// ============================================================

app.get('/api/cron/sync', verifyCronSecret, async (req, res) => {
    if (isSyncing) return res.status(200).json({ success: true, message: "Sync já em andamento." });
    res.status(202).json({ success: true, message: "Sync iniciada em segundo plano." });
    syncProductsFromBling();
});

app.post('/api/trigger-sync', verifyToken, async (req, res) => {
    if (isSyncing) {
        return res.status(400).json({ message: "A sincronização já está em andamento. Aguarde um instante." });
    }
    try {
        console.log("⚡ [TRIGGER MANUAL] Iniciado via Painel...");
        await syncProductsFromBling();
        return res.status(200).json({ success: true, message: "Todos os produtos foram sincronizados com sucesso!" });
    } catch (error) {
        console.error("❌ [TRIGGER MANUAL] Sincronização falhou:", error.message);
        
        if (error.message === "TOKEN_EXPIRADO") {
            return res.status(401).json({ 
                success: false, 
                message: "O vínculo com o Bling expirou. Você precisa acessar a URL /auth/bling para refazer o login." 
            });
        }
        
        return res.status(500).json({ success: false, message: "Falha ao sincronizar com o Bling. Tente novamente mais tarde." });
    }
});

// ROTAS PROMOÇÕES
async function restorePromotionPrices(promo) {
    if (!promo?.items?.length) return;

    for (const item of promo.items) {
        const originalPrice = Number(item.originalPrice);
        if (!Number.isFinite(originalPrice)) continue;

        const now = new Date();
        const overlapConditions = [];
        if (item.variantBlingId) overlapConditions.push({ 'items.variantBlingId': String(item.variantBlingId) });
        if (item.blingId) overlapConditions.push({ 'items.blingId': String(item.blingId) });
        if (item.productId) overlapConditions.push({ 'items.productId': String(item.productId) });
        if (overlapConditions.length === 0) continue;

        const overlapping = await Promotion.findOne({
            _id: { $ne: promo._id },
            status: 'ativa',
            startDate: { $lte: now },
            endDate: { $gte: now },
            $or: overlapConditions
        });
        if (overlapping) continue;

        if (item.isVariation && item.variantBlingId) {
            const filters = [{ "variations.blingId": String(item.variantBlingId) }];
            if (item.blingId) filters.push({ blingId: String(item.blingId), "variations.blingId": String(item.variantBlingId) });
            for (const filter of filters) {
                await Product.updateOne(
                    filter,
                    { $set: { "variations.$.price": originalPrice, updatedAt: new Date() } }
                );
            }
        } else {
            const filters = [];
            if (item.productId) filters.push({ _id: item.productId });
            if (item.blingId) filters.push({ blingId: String(item.blingId) });
            for (const filter of filters) {
                await Product.updateOne(filter, { $set: { price: originalPrice, updatedAt: new Date() } });
            }
        }
    }
}

app.get('/api/promotions', async (req, res) => {
    try {
        const now = new Date();
        await activateDuePromotions(now);
        const promos = await Promotion.find({
            status: 'ativa',
            startDate: { $lte: now },
            endDate: { $gte: now }
        }).sort({ createdAt: -1 });
        res.json(promos.map(sanitizePromotionForCatalog));
    } catch (err) {
        console.error("❌ Erro ao carregar promoções públicas:", err);
        res.status(500).json({ message: "Erro ao carregar promoções." });
    }
});

app.get('/api/admin/promotions', verifyToken, async (req, res) => {
    try {
        const promos = await Promotion.find().sort({ createdAt: -1 });
        res.json(promos);
    } catch (err) {
        console.error("❌ Erro ao carregar promoções administrativas:", err);
        res.status(500).json({ message: "Erro ao carregar promoções." });
    }
});

app.post('/api/promotions', verifyToken, async (req, res) => {
    try {
        const now = new Date();
        const status = getPromotionStatusForDates(req.body.startDate, req.body.endDate, now);
        const promo = new Promotion({ ...req.body, status });
        await promo.save();
        if (status === 'finalizada') await restorePromotionPrices(promo);
        if (typeof global.io !== 'undefined') global.io.emit('promotions_updated');
        res.status(201).json(promo);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

app.put('/api/promotions/:id', verifyToken, async (req, res) => {
    try {
        const current = await Promotion.findById(req.params.id);
        if (!current) return res.status(404).json({ message: "Promoção não encontrada." });

        const updates = { ...req.body };
        if (current.status === 'cancelada' || current.status === 'finalizada') {
            updates.status = current.status;
        } else if (req.body.status === 'cancelada' || req.body.status === 'finalizada') {
            updates.status = req.body.status;
        } else {
            const now = new Date();
            updates.status = getPromotionStatusForDates(
                req.body.startDate ?? current.startDate,
                req.body.endDate ?? current.endDate,
                now
            );
        }

        const updated = await Promotion.findByIdAndUpdate(req.params.id, updates, { new: true });
        if (updated && (updated.status === 'finalizada' || updated.status === 'cancelada')) {
            await restorePromotionPrices(updated);
        }
        if (typeof global.io !== 'undefined') global.io.emit('promotions_updated');
        res.json(updated);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

app.patch('/api/promotions/:id/cancel', verifyToken, async (req, res) => {
    try {
        const promo = await Promotion.findByIdAndUpdate(req.params.id, { status: 'cancelada' }, { new: true });
        if (promo) await restorePromotionPrices(promo);
        if (typeof global.io !== 'undefined') {
            global.io.emit('promotions_updated');
        }
        res.json(promo);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// ============================================================
// AUTENTICAÇÃO BLING (OAuth)
// ============================================================

app.get('/auth/bling', (req, res) => {
    const clientId    = process.env.BLING_CLIENT_ID;
    const redirectUri = encodeURIComponent(process.env.BLING_REDIRECT_URI);
    res.redirect(`https://www.bling.com.br/Api/v3/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${redirectUri}`);
});

app.get('/callback', async (req, res) => {
    const { code } = req.query;
    if (!code) return res.status(400).send("Código não encontrado.");
    try {
        const credentials = Buffer.from(`${process.env.BLING_CLIENT_ID}:${process.env.BLING_CLIENT_SECRET}`).toString('base64');
        const response = await axios.post('https://www.bling.com.br/Api/v3/oauth/token',
            new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: process.env.BLING_REDIRECT_URI }),
            { headers: { 'Authorization': `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' } }
        );
        const { access_token, refresh_token, expires_in } = response.data;
        await BlingToken.findOneAndUpdate({}, { access_token, refresh_token, expires_at: new Date(Date.now() + expires_in * 1000) }, { upsert: true });
        res.send("<h1>✅ Autorizado!</h1><p>JACK PEÇAS conectado ao Bling.</p>");
        syncProductsFromBling();
    } catch (error) {
        res.status(500).json(error.response?.data || error.message);
    }
});

// ============================================================
// ENDPOINT DO WEBHOOK DO BLING (HÍBRIDO: SUPORTA API V2 E V3)
// ============================================================
app.post('/api/webhooks/bling', (req, res) => {
    try {
        const { token } = req.query;
        console.log(`\n📥 [WEBHOOK INCOMING] Chamada recebida.`);

        if (!token || token !== process.env.BLING_WEBHOOK_SECRET) {
            console.warn(`⚠️  [Webhook/Bling] Token inválido ou ausente.`);
            return res.status(401).send("Não autorizado");
        }

        // Resposta rápida para o Bling não dar timeout
        res.status(200).send("OK");

        const bodyCompleto = req.body;
        
        // LOG TOTAL: Vamos printar o BODY INTEIRO para caçar os IDs escondidos
        console.log("📦 [DEBUG COMPLETO] Body recebido do Bling:", JSON.stringify(bodyCompleto, null, 2));

        // Detecta o tipo de evento (Pode vir em payload.event na V3 ou em outras chaves na V2)
        const tipoEvento = bodyCompleto?.event || bodyCompleto?.tipo || "stock.updated";
        
        // Se os dados vierem encapsulados em "data" (V3), usamos. Se não, usamos a raiz do body (V2)
        const dados = bodyCompleto?.data || bodyCompleto;

        // 1. PROCESSAMENTO DE ESTOQUE
        if (tipoEvento.includes('stock') || bodyCompleto?.quantidade !== undefined || dados?.saldoFisicoTotal !== undefined) {
            console.log("⚡ Encaminhando para processamento de ESTOQUE...");

            let idBlingProduto = dados?.produto?.id || 
                                 dados?.idProduto || 
                                 dados?.id_produto ||
                                 bodyCompleto?.idProduto ||
                                 bodyCompleto?.produto?.id ||
                                 dados?.id;

            let skuExtraido = dados?.produto?.codigo || 
                              dados?.codigo || 
                              dados?.sku || 
                              bodyCompleto?.codigo;

            let depDescricao = dados?.deposito?.id || 
                               dados?.deposito?.descricao || 
                               dados?.deposito || 
                               "Geral";

            // 🎯 CORREÇÃO CRUCIAL: Pega o saldo ISOLADO do depósito alterado. Se não existir, usa o total.
            let saldoIsoladoDaLoja = dados?.deposito?.saldoFisico ?? 
                                     dados?.saldoFisico ?? 
                                     dados?.saldoFisicoTotal ?? 
                                     dados?.balance ?? 
                                     0;

            // Fallback para API V2 clássica caso necessário
            if (!idBlingProduto && bodyCompleto?.retorno?.estoques) {
                const itemEstoque = bodyCompleto.retorno.estoques[0]?.estoque;
                if (itemEstoque) {
                    idBlingProduto = itemEstoque.id;
                    skuExtraido = itemEstoque.codigo;
                    depDescricao = itemEstoque.deposito?.nome || "Geral";
                    saldoIsoladoDaLoja = itemEstoque.estoqueAtual;
                }
            }

            const dadosAdaptados = {
                produto: {
                    id: idBlingProduto ? String(idBlingProduto) : null,
                    codigo: skuExtraido ? String(skuExtraido).trim() : null
                },
                deposito: {
                    descricao: String(depDescricao)
                },
                saldoFisicoTotal: Number(saldoIsoladoDaLoja) // Enviamos o valor isolado da filial para processamento
            };

            processStockWebhook(dadosAdaptados);
        }
        
        // 2. PROCESSAMENTO DE PRODUTO (CADASTRO / ALTERAÇÃO / EXCLUSÃO) - 🛠️ CORRIGIDO AQUI
        else if (tipoEvento.includes('product')) {
            const dadosProdutoAdaptados = {
                id: dados.id || dados.idProduto,
                nome: dados.nome,
                preco: dados.preco,
                codigo: dados.codigo || dados.sku,
                idProdutoPai: dados.idProdutoPai,
                situacao: dados.situacao, // 🔥 ADICIONE ESSA LINHA PARA CAPTURAR A EXCLUSÃO
                formato: dados.formato,
                variacoes: dados.variacoes
            };

            // Se o evento disparado for especificamente de exclusão
            if (tipoEvento === 'product.deleted') {
                console.log("🗑️ Encaminhando para EXCLUSÃO de produto...");
                processProductDeleteWebhook(dadosProdutoAdaptados.id);
            } else {
                console.log("⚡ Encaminhando para processamento de PRODUTO (Cadastro/Preço)...");
                processProductWebhook(dadosProdutoAdaptados);
            }
        }

    } catch (error) {
        console.error("❌ Erro crítico no ponto de entrada do webhook:", error.message);
    }
});

// ============================================================
// ROTAS DE PRODUTOS
// ============================================================

app.get('/api/products', async (req, res) => {
    try {
        const storeKey = req.query.store === undefined ? null : normalizeCatalogStore(req.query.store);
        if (req.query.store !== undefined && !storeKey) {
            return res.status(400).json({ message: "Loja inválida." });
        }
        const { page = 1, limit = 25, search, category, subcategory } = req.query;
        const skip  = (parseInt(page) - 1) * parseInt(limit);
        const query = {};
        if (category)    query.category    = category;
        if (subcategory) query.subcategory = subcategory;
        if (search) {
            const term = search.trim();
            query.name = { $regex: term, $options: 'i' };
        }
        const [products, total] = await Promise.all([
            Product.find(query).sort({ blingId: -1 }).skip(skip).limit(parseInt(limit)).lean(),
            Product.countDocuments(query)
        ]);
        res.json({
            products: products.map(product => sanitizeProductForCatalog(product, storeKey)),
            total,
            pages: Math.ceil(total / parseInt(limit)),
            currentPage: parseInt(page)
        });
    } catch (error) {
        console.error("❌ ERRO CRÍTICO NA ROTA /api/products:", error);
        res.status(500).json({ message: "Erro ao carregar produtos." });
    }
});

app.get('/api/admin/products', verifyToken, async (req, res) => {
    try {
        const { page = 1, limit = 25, search, category, subcategory } = req.query;
        const skip = (parseInt(page) - 1) * parseInt(limit);
        const query = {};
        if (category) query.category = category;
        if (subcategory) query.subcategory = subcategory;
        if (search) {
            const term = search.trim();
            query.$or = [{ name: { $regex: term, $options: 'i' } }, { sku: term }];
        }
        const [products, total] = await Promise.all([
            Product.find(query).sort({ blingId: -1 }).skip(skip).limit(parseInt(limit)).lean(),
            Product.countDocuments(query)
        ]);
        res.json({ products, total, pages: Math.ceil(total / parseInt(limit)), currentPage: parseInt(page) });
    } catch (error) {
        console.error("❌ Erro na rota administrativa de produtos:", error);
        res.status(500).json({ message: "Erro ao carregar produtos." });
    }
});

app.put('/api/products/:id', verifyToken, async (req, res) => {
    try {
        const data = { ...req.body };
        if (typeof data.variations === 'string') { try { data.variations = JSON.parse(data.variations); } catch { data.variations = []; } }
        if (typeof data.attributes === 'string') { try { data.attributes = JSON.parse(data.attributes); } catch { data.attributes = {}; } }
        else if (!data.attributes) data.attributes = {};
        const updated = await Product.findByIdAndUpdate(req.params.id, data, { new: true, runValidators: true });
        if (!updated) return res.status(404).json({ message: "Produto não encontrado." });
        res.json(updated);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.delete('/api/products/:id', verifyToken, async (req, res) => {
    try { await Product.findByIdAndDelete(req.params.id); res.sendStatus(204); }
    catch { res.status(500).json({ message: "Erro ao excluir" }); }
});

app.post('/api/products/batch', verifyToken, async (req, res) => {
    try {
        const { products } = req.body;
        if (!Array.isArray(products)) return res.status(400).json({ error: "Corpo deve ser um array." });
        const ops = products.map(p => ({
            updateOne: {
                filter: p.blingId ? { blingId: String(p.blingId) } : { sku: p.sku },
                update: { $set: p }, upsert: true
            }
        }));
        const result = await Product.bulkWrite(ops);
        res.status(200).json({ message: "Lote processado", detalhes: result });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ============================================================
// DASHBOARD
// ============================================================

app.get('/api/dashboard/stats', verifyToken, async (req, res) => {
    try {
        const { period, startDate, endDate } = req.query;
        const agora = new Date();
        let startActual, endActual, startCompare = null, endCompare = null;

        if (period === 'today') {
            startActual  = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate(), 0, 0, 0);
            endActual    = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate(), 23, 59, 59);
            startCompare = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate() - 1, 0, 0, 0);
            endCompare   = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate() - 1, 23, 59, 59);
        } else if (period === '15days') {
            startActual  = new Date(agora.getTime() - 15 * 864e5);
            endActual    = agora;
            startCompare = new Date(startActual.getTime() - 15 * 864e5);
            endCompare   = startActual;
        } else if (period === 'custom' && startDate && endDate) {
            const [sY, sM, sD] = startDate.split('-');
            const [eY, eM, eD] = endDate.split('-');
            startActual = new Date(sY, sM - 1, sD, 0, 0, 0);
            endActual   = new Date(eY, eM - 1, eD, 23, 59, 59);
        } else {
            startActual  = new Date(agora.getTime() - 30 * 864e5);
            endActual    = agora;
            startCompare = new Date(startActual.getTime() - 30 * 864e5);
            endCompare   = startActual;
        }

        const range = { $gte: startActual, $lte: endActual };

        const [
            totalVisits, uniqueUsers,
            clickSaoRoque, clickCotia, clickIbiuna,
            totalVisitsCompare, uniqueUsersCompare,
            allProductsList
        ] = await Promise.all([
            Analytics.countDocuments({ type: 'pageview', createdAt: range }),
            Analytics.countDocuments({ type: 'pageview', isNewUser: true, createdAt: range }),
            Analytics.countDocuments({ type: 'click_whatsapp', location: 'sao_roque', createdAt: range }),
            Analytics.countDocuments({ type: 'click_whatsapp', location: 'cotia',     createdAt: range }),
            Analytics.countDocuments({ type: 'click_whatsapp', location: 'ibiuna',    createdAt: range }),
            startCompare ? Analytics.countDocuments({ type: 'pageview', createdAt: { $gte: startCompare, $lte: endCompare } }) : Promise.resolve(0),
            startCompare ? Analytics.countDocuments({ type: 'pageview', isNewUser: true, createdAt: { $gte: startCompare, $lte: endCompare } }) : Promise.resolve(0),
            Product.find({}, { category: 1, subcategory: 1, hasVariations: 1, variations: 1, stock_by_store: 1 }).lean()
        ]);

        const totalProducts = allProductsList.length;
        const catMap = {};

        for (const p of allProductsList) {
            const cat = p.category || 'Sem Categoria';
            const sub = p.subcategory || 'Geral';
            if (!catMap[cat]) catMap[cat] = { products: 0, stock: { SaoRoque: 0, Cotia: 0, Ibiuna: 0 }, subs: {} };
            if (!catMap[cat].subs[sub]) catMap[cat].subs[sub] = { products: 0, stock: { SaoRoque: 0, Cotia: 0, Ibiuna: 0 } };

            let sr = 0, co = 0, ib = 0;
            if (p.hasVariations && p.variations?.length > 0) {
                for (const v of p.variations) { sr += v.stock_by_store?.SaoRoque ?? 0; co += v.stock_by_store?.Cotia ?? 0; ib += v.stock_by_store?.Ibiuna ?? 0; }
            } else {
                sr = p.stock_by_store?.SaoRoque ?? 0; co = p.stock_by_store?.Cotia ?? 0; ib = p.stock_by_store?.Ibiuna ?? 0;
            }

            catMap[cat].products++; catMap[cat].stock.SaoRoque += sr; catMap[cat].stock.Cotia += co; catMap[cat].stock.Ibiuna += ib;
            catMap[cat].subs[sub].products++; catMap[cat].subs[sub].stock.SaoRoque += sr; catMap[cat].subs[sub].stock.Cotia += co; catMap[cat].subs[sub].stock.Ibiuna += ib;
        }

        const catalogStats = Object.entries(catMap).map(([name, data]) => ({
            name, totalProducts: data.products,
            stock: { SaoRoque: data.stock.SaoRoque, Cotia: data.stock.Cotia, Ibiuna: data.stock.Ibiuna, total: data.stock.SaoRoque + data.stock.Cotia + data.stock.Ibiuna },
            subcategories: Object.entries(data.subs).map(([subName, subData]) => ({
                name: subName, products: subData.products,
                stock: { SaoRoque: subData.stock.SaoRoque, Cotia: subData.stock.Cotia, Ibiuna: subData.stock.Ibiuna, total: subData.stock.SaoRoque + subData.stock.Cotia + subData.stock.Ibiuna }
            })).sort((a, b) => b.products - a.products)
        })).sort((a, b) => b.totalProducts - a.totalProducts);

        res.status(200).json({
            total: totalProducts, catalogStats,
            analytics: {
                totalVisits, uniqueUsers,
                stores: { sao_roque: clickSaoRoque, cotia: clickCotia, ibiuna: clickIbiuna },
                compare: { hasCompare: !!startCompare, totalVisitsCompare, uniqueUsersCompare }
            }
        });
    } catch (error) {
        console.error("Erro no dashboard:", error);
        res.status(500).json({ error: 'Erro interno no servidor' });
    }
});

// ============================================================
// ANALYTICS
// ============================================================

app.post('/api/analytics', async (req, res) => {
    try {
        const { type, location, isNewUser } = req.body;
        if (!type || !location) return res.status(400).json({ error: 'Dados incompletos' });
        await new Analytics({ type, location, isNewUser: !!isNewUser }).save();
        res.status(201).json({ success: true });
    } catch { res.status(500).json({ error: 'Internal Server Error' }); }
});

// ============================================================
// CATEGORIAS E ATRIBUTOS
// ============================================================

app.get('/api/attributes', async (_, res) => {
    const attributes = await Attribute.find().lean();
    res.json(attributes.map(attribute => ({
        options: (attribute.options || [])
            .filter(option => option && typeof option === 'object' && option.name)
            .map(option => ({ name: option.name, color: option.color }))
    })));
});
app.get('/api/admin/attributes', verifyToken, async (_, res) => res.json(await Attribute.find()));
app.post('/api/attributes',    verifyToken, async (req, res) => { const a = new Attribute(req.body); await a.save(); res.status(201).json(a); });
app.put('/api/attributes/:id', verifyToken, async (req, res) => res.json(await Attribute.findByIdAndUpdate(req.params.id, req.body, { new: true })));
app.delete('/api/attributes/:id', verifyToken, async (req, res) => { await Attribute.findByIdAndDelete(req.params.id); res.sendStatus(204); });

app.get('/api/categories', async (_, res) => {
    const categories = await Category.find().lean();
    res.json(categories.map(category => ({
        name: category.name,
        subcategories: Array.isArray(category.subcategories) ? category.subcategories : []
    })));
});
app.get('/api/admin/categories', verifyToken, async (_, res) => res.json(await Category.find()));
app.post('/api/categories',    verifyToken, async (req, res) => { const c = new Category(req.body); await c.save(); res.status(201).json(c); });
app.put('/api/categories/:id', verifyToken, async (req, res) => res.json(await Category.findByIdAndUpdate(req.params.id, req.body, { new: true })));
app.delete('/api/categories/:id', verifyToken, async (req, res) => { await Category.findByIdAndDelete(req.params.id); res.sendStatus(204); });

// ============================================================
// LOGIN
// ============================================================

app.post('/api/login', (req, res) => {
    const { email, password } = req.body;
    if (email === process.env.ADMIN_EMAIL && password === process.env.ADMIN_PASSWORD) {
        const token = jwt.sign({ role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '8h' });
        return res.status(200).json({ message: "Sucesso!", token });
    }
    res.status(401).json({ message: "E-mail ou senha incorretos." });
});

// ============================================================
// START
// ============================================================

http.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Servidor JACK PEÇAS rodando com Socket.io na porta ${PORT}`);
});