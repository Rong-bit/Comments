// 定義評級常量
const PERFORMANCE_LEVELS = {
    LEVEL_1: {
        level: '亟待改進',
        keywords: ['懶', '懶惰', '散漫', '欠佳', '較差', '不理想', '待加強']
    },
    LEVEL_2: {
        level: '需再加強',
        keywords: ['需加強', '待改進', '不足']
    },
    LEVEL_3: {
        level: '表現良好',
        keywords: ['良好', '守規', '整潔']
    },
    LEVEL_4: {
        level: '表現優秀',
        keywords: ['優秀', '優異', '認真積極']
    },
    LEVEL_5: {
        level: '表現卓越',
        keywords: ['卓越', '傑出', '極佳']
    }
};

/**
 * AI 評語生成：依序嘗試（配額分模型計）。
 * 新使用者已無法呼叫 2.5 Flash Lite，改優先 3.5 Flash Lite；2.5 留作備援。
 */
const GEMINI_GENERATE_MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash'
];

/**
 * 呼叫 Gemini generateContent（內部用）。
 * @return {{ code: number, text: string, json: Object|null }}
 */
function callGeminiGenerateContent_(apiKey, modelId, requestBody) {
    const url =
        'https://generativelanguage.googleapis.com/v1beta/models/' +
        encodeURIComponent(modelId) +
        ':generateContent?key=' +
        encodeURIComponent(apiKey);
    const response = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        muteHttpExceptions: true,
        payload: JSON.stringify(requestBody)
    });
    const code = response.getResponseCode();
    const text = response.getContentText();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch (e) {
        Logger.log('解析響應 JSON 失敗: ' + e);
    }
    return { code: code, text: text, json: json };
}

/** 生活評語字數下限／上限（以不含空白字元計） */
const LIFE_COMMENT_CHAR_MIN = 30;
const LIFE_COMMENT_CHAR_MAX = 40;
/** 字數不符時，額外呼叫模型重寫的最多次數 */
const LIFE_COMMENT_REVISE_MAX = 2;

function normalizeLifeComment_(raw) {
    var s = String(raw != null ? raw : '').trim();
    if (!s) {
        return '';
    }
    var first = s.split(/\r?\n/)[0].trim();
    return first.replace(/^\uFEFF/, '').trim();
}

function countLifeCommentChars_(text) {
    return normalizeLifeComment_(text).replace(/\s/g, '').length;
}

function extractFirstCandidateText_(result) {
    try {
        if (!result || !result.candidates || !result.candidates[0] || !result.candidates[0].content) {
            return null;
        }
        var parts = result.candidates[0].content.parts;
        if (!parts || !parts[0] || parts[0].text === undefined || parts[0].text === null) {
            return null;
        }
        var t = String(parts[0].text).trim();
        return t === '' ? null : t;
    } catch (e) {
        return null;
    }
}

/**
 * 生活評語用的 generationConfig。
 * Gemini 2.5 Flash 預設會做「思考」（usageMetadata.thoughtsTokenCount），與正文共用 maxOutputTokens；
 * 若上限過低會出現 finishReason: MAX_TOKENS、正文被截成殘句。2.5 系列另於 cloneRequestBodyForGeminiModel_ 關閉思考。
 * @param {Object=} opt 選填：temperature、topP、topK、maxOutputTokens
 */
function buildLifeCommentGenerationConfig_(opt) {
    const o = opt || {};
    return {
        temperature: o.temperature !== undefined && o.temperature !== null ? o.temperature : 0.7,
        maxOutputTokens:
            o.maxOutputTokens !== undefined && o.maxOutputTokens !== null ? o.maxOutputTokens : 2048,
        topP: o.topP !== undefined && o.topP !== null ? o.topP : 0.8,
        topK: o.topK !== undefined && o.topK !== null ? o.topK : 10
    };
}

/**
 * 依模型複製 generateContent 請求：僅對 gemini-2.5* 附加 thinkingBudget=0（關閉內部思考，省延遲與 token）；
 * gemini-2.0* 等勿帶 thinkingConfig，以免 INVALID_ARGUMENT。
 */
function cloneRequestBodyForGeminiModel_(requestBody, modelId) {
    const body = JSON.parse(JSON.stringify(requestBody));
    if (!body.generationConfig) {
        body.generationConfig = {};
    }
    const id = String(modelId || '');
    if (/^gemini-2\.5/.test(id)) {
        body.generationConfig.thinkingConfig = { thinkingBudget: 0 };
    } else if (body.generationConfig.thinkingConfig) {
        delete body.generationConfig.thinkingConfig;
    }
    return body;
}

/**
 * 依 GEMINI_GENERATE_MODELS 嘗試 generateContent。
 * @return {{ statusCode: number, responseText: string, result: Object|null, triedFallback: boolean }}
 */
function callGeminiWithModelFallback_(apiKey, requestBody) {
    let statusCode = 500;
    let responseText = '';
    let result = null;
    let triedFallback = false;
    for (let mi = 0; mi < GEMINI_GENERATE_MODELS.length; mi++) {
        const modelId = GEMINI_GENERATE_MODELS[mi];
        Logger.log('使用模型: ' + modelId);
        const bodyForModel = cloneRequestBodyForGeminiModel_(requestBody, modelId);
        Logger.log('[Gemini] ' + modelId + ' 實際送出的 generationConfig: ' + JSON.stringify(bodyForModel.generationConfig));
        const r = callGeminiGenerateContent_(apiKey, modelId, bodyForModel);
        statusCode = r.code;
        responseText = r.text;
        result = r.json;

        Logger.log('收到 API 響應，狀態碼: ' + statusCode);
        Logger.log('響應內容: ' + responseText);
        if (statusCode === 200 && result && result.usageMetadata) {
            const um = result.usageMetadata;
            const thoughts =
                um.thoughtsTokenCount !== undefined && um.thoughtsTokenCount !== null
                    ? String(um.thoughtsTokenCount)
                    : '（無／不適用）';
            Logger.log(
                '[Gemini] usageMetadata thoughtsTokenCount=' +
                    thoughts +
                    ', candidatesTokenCount=' +
                    um.candidatesTokenCount +
                    ', totalTokenCount=' +
                    (um.totalTokenCount !== undefined ? um.totalTokenCount : '—')
            );
        }

        const hasNextModel = mi < GEMINI_GENERATE_MODELS.length - 1;
        const modelUnavailable =
            responseText &&
            (responseText.indexOf('no longer available') !== -1 ||
                responseText.indexOf('is not found') !== -1 ||
                responseText.indexOf('not supported for generateContent') !== -1 ||
                responseText.indexOf('Call ListModels') !== -1);

        if (hasNextModel && statusCode === 429) {
            triedFallback = true;
            Logger.log('HTTP 429（配額或速率限制），改試備援模型…');
            continue;
        }
        if (hasNextModel && modelUnavailable) {
            triedFallback = true;
            Logger.log('該模型已停用或未開放，改試備援模型…');
            continue;
        }
        break;
    }
    return {
        statusCode: statusCode,
        responseText: responseText,
        result: result,
        triedFallback: triedFallback
    };
}

// Properties Service 相關函數
function setGlobalClassCode(value) {
    PropertiesService.getScriptProperties().setProperty('classCode', value);
}

function getGlobalClassCode() {
    return PropertiesService.getScriptProperties().getProperty('classCode');
}


function setApiKey(apiKey) {
    try {
        // 直接儲存並返回結果
        PropertiesService.getScriptProperties().setProperty('API_KEY', apiKey);
        return true;  // 簡化返回值
    } catch (error) {
        Logger.log('儲存 API Key 錯誤: ' + error);
        return false;
    }
}

function getApiKey() {
    try {
        return PropertiesService.getScriptProperties().getProperty('API_KEY');
    } catch (error) {
        Logger.log('讀取 API Key 錯誤: ' + error);
        return null;
    }
}

// 緩存評語等級結果
const CACHE_DURATION = 21600;  // 緩存時間 6 小時（秒）

function getCommentLevel(teacherComment) {
    try {
        const cache = CacheService.getScriptCache();
        const cacheKey = 'comment_level_' + Utilities.base64Encode(teacherComment);
        
        // 檢查緩存
        const cachedLevel = cache.get(cacheKey);
        if (cachedLevel) {
            Logger.log(`使用緩存的評語等級: ${teacherComment} => ${cachedLevel}`);
            return parseInt(cachedLevel);
        }
        
        // 從評語選項獲取等級
        const level = processComment(teacherComment);
        
        // 存入緩存
        cache.put(cacheKey, level.toString(), CACHE_DURATION);
        Logger.log(`新評語等級已緩存: ${teacherComment} => ${level}`);
        
        return level;
    } catch (error) {
        Logger.log(`獲取評語等級時出錯: ${error}`);
        return 3; // 返回預設等級
    }
}

function processComment(teacherComment, textComment = '') {
    try {
        Logger.log("開始處理評語:", teacherComment);
        
        const fullComment = teacherComment + (textComment || '');
        
        // 1. 從評語選項獲取等級（優先）
        const sheetLevel = getLevelFromSheet(teacherComment);
        if (sheetLevel) {
            Logger.log("使用試算表等級:", sheetLevel);
            return sheetLevel;
        }
        
        // 2. 使用關鍵字判斷（備用）
        const keywordLevel = getKeywordLevel(fullComment);
        Logger.log("使用關鍵字等級:", keywordLevel);
        return keywordLevel;
        
    } catch (error) {
        Logger.log("處理評語時出錯: " + error);
        return 3; // 返回預設等級
    }
}

function getLevelFromSheet(comment) {
    try {
        const sheet = SpreadsheetApp.openById('1feTTqBvaG34Tr74HoyA5dGQ3efDhrtdbyJQLRdMnmdc')
            .getSheetByName('評語選項');
        
        if (!sheet) {
            Logger.log('找不到評語選項工作表');
            return null;
        }
        
        const lastRow = sheet.getLastRow();
        if (lastRow < 2) {
            Logger.log('工作表中沒有資料');
            return null;
        }
        
        const data = sheet.getRange("A2:B" + lastRow).getValues();
        
        // 精確匹配
        for (const [commentText, level] of data) {
            if (commentText === comment && level !== '') {
                Logger.log(`找到完全匹配: "${commentText}" => ${level}`);
                return parseInt(level);
            }
        }
        
        // 部分匹配
        for (const [commentText, level] of data) {
            if (comment.includes(commentText) && level !== '') {
                Logger.log(`找到部分匹配: "${commentText}" => ${level}`);
                return parseInt(level);
            }
        }
        
        Logger.log('未找到匹配的評語');
        return null;
        
    } catch (error) {
        Logger.log('獲取試算表等級失敗：' + error);
        return null;
    }
}

function getKeywordLevel(fullComment) {
    try {
        // 檢查極端值（1或5）
        for (const keyword of PERFORMANCE_LEVELS.LEVEL_5.keywords) {
            if (fullComment.includes(keyword)) return 5;
        }
        
        for (const keyword of PERFORMANCE_LEVELS.LEVEL_1.keywords) {
            if (fullComment.includes(keyword)) return 1;
        }
        
        // 檢查其他等級
        for (const keyword of PERFORMANCE_LEVELS.LEVEL_4.keywords) {
            if (fullComment.includes(keyword)) return 4;
        }
        
        for (const keyword of PERFORMANCE_LEVELS.LEVEL_2.keywords) {
            if (fullComment.includes(keyword)) return 2;
        }
        
        for (const keyword of PERFORMANCE_LEVELS.LEVEL_3.keywords) {
            if (fullComment.includes(keyword)) return 3;
        }
        
        // 預設返回中等級
        return 3;
        
    } catch (error) {
        Logger.log('關鍵字判斷失敗：' + error);
        return 3;
    }
}

function processCommentsInSheet() {
    try {
        Logger.log("開始處理評語選項工作表");
        
        // 獲取評語選項工作表
        const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
        const sheet = spreadsheet.getSheetByName('評語選項');
        
        if (!sheet) {
            throw new Error('找不到「評語選項」工作表');
        }
        
        // 獲取資料範圍
        const lastRow = sheet.getLastRow();
        if (lastRow < 2) {
            throw new Error('工作表中沒有資料');
        }
        
        // 獲取 A 列的所有評語
        const comments = sheet.getRange("A2:A" + lastRow).getValues();
        
        Logger.log(`總共找到 ${lastRow - 1} 筆評語`);
        
        // 處理每一行評語
        for (let i = 0; i < comments.length; i++) {
            const comment = comments[i][0];
            
            if (comment && comment.trim()) {
                try {
                    const level = processComment(comment.trim());
                    Logger.log(`處理第 ${i + 2} 行: "${comment}" => ${level}`);
                    
                    // 直接寫入對應的 B 欄位置
                    sheet.getRange(i + 2, 2).setValue(level);
                    
                    // 每處理5筆暫停一下
                    if ((i + 1) % 5 === 0) {
                        Logger.log(`已處理 ${i + 1}/${comments.length} 筆評語`);
                        Utilities.sleep(1000);
                    }
                    
                } catch (error) {
                    Logger.log(`處理評語 "${comment}" 時發生錯誤: ${error}`);
                    sheet.getRange(i + 2, 2).setValue("");  // 錯誤時寫入預設值
                }
            }
        }
        
        Logger.log("評語處理完成");
        return {
            success: true,
            message: `成功處理 ${comments.length} 筆評語`
        };
        
    } catch (error) {
        Logger.log("處理評語選項時發生錯誤: " + error);
        return {
            success: false,
            message: "處理失敗：" + error.message
        };
    }
}

function testAIGeneration() {
    Logger.log("=== 測試 AI 評語生成 ===");
    
    // 測少測試案例數量，避免超出配額
    const testCases = [
        "資質聰慧、時學時廢",
        "品學兼優，堪為表率"
    ];
    
    Logger.log("開始批次測試...");
    
    const results = testCases.map(comment => {
        const result = processComment(comment,"");
        Logger.log(`評語: "${comment}" => 等級: ${result}`);
        // 在每次呼叫之間添加延遲
        Utilities.sleep(3000);
        return { comment, level: result };
    });
    
    Logger.log("測試結果摘要：");
    results.forEach(({ comment, level }) => {
        Logger.log(`${comment}: ${level}`);
    });
    
    return "測試完成";
}

function generateAIComments(teacherComment) {
    Logger.log("=== 開始生成 AI 評語 ===");
    Logger.log("教師評語: " + teacherComment);
    
    try {
        const API_KEY = PropertiesService.getScriptProperties().getProperty('API_KEY');
        if (!API_KEY || API_KEY.trim() === '') {
            Logger.log('未找到 API Key');
            return {
                success: false,
                textComment: "評語生成失敗：未設置 API Key，請先在上方輸入並儲存 API Key",
                teacherComment: teacherComment,
                level: 3,
                error: 'API_KEY_NOT_SET'
            };
        }

        Logger.log('使用 API Key 前綴: ' + API_KEY.substring(0, 10) + '...');

        const prompt = `作為一位經驗豐富的教師，請根據以下導師評語「${teacherComment}」，生成一段精簡的生活評語。

要求：
1. 字數必須嚴格控制在30-40字之間
2. 必須是完整的一句話
3. 禁止使用制式用語
4. 必須以"你"開頭
5. 必須包含具體表現和鼓勵
6. 結尾必須完整（不使用省略號）`;

        Logger.log('發送請求到 Gemini API...');
        
        const requestBody = {
            contents: [{
                parts: [{ text: prompt }]
            }],
            generationConfig: buildLifeCommentGenerationConfig_({
                temperature: 0.7
            })
        };
        
        Logger.log('請求內容: ' + JSON.stringify(requestBody));

        const fb = callGeminiWithModelFallback_(API_KEY, requestBody);
        const statusCode = fb.statusCode;
        const responseText = fb.responseText;
        let result = fb.result;
        const triedFallback = fb.triedFallback;
        
        // 檢查 HTTP 狀態碼
        if (statusCode !== 200) {
            Logger.log('API 請求失敗，狀態碼: ' + statusCode);
            let errorMessage = 'API 請求失敗';
            let errorType = 'API_REQUEST_FAILED';
            let retryAfter = null;
            
            try {
                const errorResult = result && result.error ? result : JSON.parse(responseText);
                if (errorResult.error && errorResult.error.message) {
                    errorMessage = errorResult.error.message;
                    
                    // 處理配額超限錯誤
                    if (errorMessage.includes('quota') || errorMessage.includes('Quota exceeded') || statusCode === 429) {
                        errorType = 'QUOTA_EXCEEDED';
                        // 提取重試時間（訊息文字或 RetryInfo）
                        let retrySec = null;
                        const retryMatch = errorMessage.match(/retry in ([\d.]+)s/i);
                        if (retryMatch) {
                            retrySec = parseFloat(retryMatch[1]);
                        } else if (errorResult.error.details && errorResult.error.details.length) {
                            for (let di = 0; di < errorResult.error.details.length; di++) {
                                const d = errorResult.error.details[di];
                                if (d && d['@type'] && d['@type'].indexOf('RetryInfo') !== -1 && d.retryDelay) {
                                    const m2 = String(d.retryDelay).match(/^([\d.]+)s$/);
                                    if (m2) {
                                        retrySec = parseFloat(m2[1]);
                                        break;
                                    }
                                }
                            }
                        }
                        if (retrySec !== null) {
                            retryAfter = retrySec;
                            const waitHint =
                                retrySec < 120
                                    ? `約 ${Math.ceil(retrySec)} 秒`
                                    : `約 ${Math.ceil(retrySec / 60)} 分鐘`;
                            const suffix =
                                triedFallback && statusCode === 429
                                    ? '（已嘗試備援模型仍失敗）'
                                    : '';
                            errorMessage =
                                `Gemini 免費層配額已用盡或觸發速率限制，請等待 ${waitHint} 後再試，或至 Google AI Studio 為專案啟用計費以取得較高額度。${suffix}\n\n官方說明：https://ai.google.dev/gemini-api/docs/rate-limits`;
                        } else {
                            errorMessage =
                                'Gemini API 配額不足或專案未啟用付費額度。請稍後再試，或至 Google AI Studio 檢查計費與 API 用量。\n\nhttps://ai.google.dev/gemini-api/docs/rate-limits';
                        }
                    }
                    // 處理常見的 API Key 錯誤
                    else if (errorMessage.includes('API key') || errorMessage.includes('invalid') || statusCode === 401 || statusCode === 403) {
                        errorMessage = 'API Key 無效或已過期，請檢查並重新設置';
                        errorType = 'INVALID_API_KEY';
                    }
                }
            } catch (e) {
                Logger.log('解析錯誤響應失敗: ' + e);
            }
            
            return {
                success: false,
                textComment: "評語生成失敗：" + errorMessage,
                teacherComment: teacherComment,
                level: 3,
                error: errorType,
                retryAfter: retryAfter
            };
        }
        
        if (!result) {
            try {
                result = JSON.parse(responseText);
            } catch (e) {
                Logger.log('解析成功響應失敗: ' + e);
                return {
                    success: false,
                    textComment: '評語生成失敗：無法解析 API 響應',
                    teacherComment: teacherComment,
                    level: 3,
                    error: 'INVALID_RESPONSE'
                };
            }
        }
        
        // 檢查 API 響應
        if (result.error) {
            Logger.log('API 返回錯誤: ' + JSON.stringify(result.error));
            let errorMessage = result.error.message || '未知錯誤';
            let errorType = 'API_ERROR';
            let retryAfter = null;
            
            // 處理配額超限錯誤（少數情況下 HTTP 200 仍帶 error）
            if (errorMessage.includes('quota') || errorMessage.includes('Quota exceeded')) {
                errorType = 'QUOTA_EXCEEDED';
                let retrySec = null;
                const retryMatch = errorMessage.match(/retry in ([\d.]+)s/i);
                if (retryMatch) {
                    retrySec = parseFloat(retryMatch[1]);
                } else if (result.error.details && result.error.details.length) {
                    for (let di = 0; di < result.error.details.length; di++) {
                        const d = result.error.details[di];
                        if (d && d['@type'] && d['@type'].indexOf('RetryInfo') !== -1 && d.retryDelay) {
                            const m2 = String(d.retryDelay).match(/^([\d.]+)s$/);
                            if (m2) {
                                retrySec = parseFloat(m2[1]);
                                break;
                            }
                        }
                    }
                }
                if (retrySec !== null) {
                    retryAfter = retrySec;
                    const waitHint =
                        retrySec < 120
                            ? `約 ${Math.ceil(retrySec)} 秒`
                            : `約 ${Math.ceil(retrySec / 60)} 分鐘`;
                    errorMessage =
                        `Gemini 免費層配額已用盡或觸發速率限制，請等待 ${waitHint} 後再試，或至 Google AI Studio 為專案啟用計費。\n\nhttps://ai.google.dev/gemini-api/docs/rate-limits`;
                } else {
                    errorMessage =
                        'Gemini API 配額不足。請稍後再試，或至 Google AI Studio 檢查計費與用量。\n\nhttps://ai.google.dev/gemini-api/docs/rate-limits';
                }
            }
            // 處理常見的 API Key 錯誤
            else if (errorMessage.includes('API key') || errorMessage.includes('invalid') || errorMessage.includes('permission')) {
                errorMessage = 'API Key 無效或權限不足，請檢查並重新設置';
                errorType = 'INVALID_API_KEY';
            }
            
            return {
                success: false,
                textComment: "評語生成失敗：" + errorMessage,
                teacherComment: teacherComment,
                level: 3,
                error: errorType,
                retryAfter: retryAfter
            };
        }
        
        try {
            if (result.candidates && result.candidates[0] && result.candidates[0].finishReason) {
                Logger.log('Gemini finishReason: ' + result.candidates[0].finishReason);
            }
        } catch (eFr) {
            // ignore
        }

        let rawText = extractFirstCandidateText_(result);
        if (rawText === null) {
            Logger.log('API 響應格式錯誤: ' + JSON.stringify(result));
            return {
                success: false,
                textComment: "評語生成失敗：API 響應格式錯誤",
                teacherComment: teacherComment,
                level: 3,
                error: 'INVALID_RESPONSE'
            };
        }

        let generatedComment = normalizeLifeComment_(rawText);
        Logger.log('生成的評語（正規化後）: ' + generatedComment);
        let charCount = countLifeCommentChars_(generatedComment);
        Logger.log('字數（不含空白）: ' + charCount);

        let reviseRound = 0;
        while (
            (charCount < LIFE_COMMENT_CHAR_MIN || charCount > LIFE_COMMENT_CHAR_MAX) &&
            reviseRound < LIFE_COMMENT_REVISE_MAX
        ) {
            reviseRound++;
            Logger.log(
                '字數為 ' +
                    charCount +
                    '（不含空白），不在 ' +
                    LIFE_COMMENT_CHAR_MIN +
                    '～' +
                    LIFE_COMMENT_CHAR_MAX +
                    '，第 ' +
                    reviseRound +
                    '/' +
                    LIFE_COMMENT_REVISE_MAX +
                    ' 次重寫…'
            );
            const teacherOneLine = String(teacherComment).replace(/\r?\n/g, ' ').trim();
            const prevOneLine = String(generatedComment).replace(/\r?\n/g, ' ').trim();
            const revisePrompt =
                '導師對這位學生的評語是：「' +
                teacherOneLine +
                '」。\n' +
                '你上一版生活評語如下（不含空白的字數為 ' +
                charCount +
                ' 字，不符合必須落在 ' +
                LIFE_COMMENT_CHAR_MIN +
                '～' +
                LIFE_COMMENT_CHAR_MAX +
                ' 字的要求）：「' +
                prevOneLine +
                '」\n' +
                '請「完全重寫」新的生活評語，不要沿用上一版的句子與節奏。\n\n' +
                '硬性規定：\n' +
                '- 評語本文的字數（不含任何空白字元）必須落在 ' +
                LIFE_COMMENT_CHAR_MIN +
                '～' +
                LIFE_COMMENT_CHAR_MAX +
                ' 字之間。\n' +
                '- 只輸出評語本文一行：不要用引號包圍全文、不要加前綴如「評語：」、不要條列、不要任何說明。\n' +
                '- 必須是完整的一句話，以「你」開頭，含具體表現與鼓勵，結尾完整且不用省略號。\n' +
                '- 避免制式套話。';

            const reviseBody = {
                contents: [{ parts: [{ text: revisePrompt }] }],
                generationConfig: buildLifeCommentGenerationConfig_({
                    temperature: 0.35,
                    topP: 0.85,
                    topK: 12
                })
            };
            const fbRev = callGeminiWithModelFallback_(API_KEY, reviseBody);
            if (fbRev.statusCode !== 200) {
                Logger.log('重寫請求失敗，HTTP ' + fbRev.statusCode);
                break;
            }
            let resRev = fbRev.result;
            if (!resRev) {
                try {
                    resRev = JSON.parse(fbRev.responseText);
                } catch (eRev) {
                    Logger.log('重寫響應解析失敗: ' + eRev);
                    break;
                }
            }
            if (resRev.error) {
                Logger.log('重寫響應含 error: ' + JSON.stringify(resRev.error));
                break;
            }
            const raw2 = extractFirstCandidateText_(resRev);
            if (raw2 === null) {
                Logger.log('重寫結果無有效文字');
                break;
            }
            generatedComment = normalizeLifeComment_(raw2);
            charCount = countLifeCommentChars_(generatedComment);
            Logger.log('重寫後評語: ' + generatedComment + ' （字數不含空白: ' + charCount + '）');
        }

        if (charCount < LIFE_COMMENT_CHAR_MIN || charCount > LIFE_COMMENT_CHAR_MAX) {
            return {
                success: false,
                textComment:
                    '評語生成失敗：本次產出字數為 ' +
                    charCount +
                    ' 字（不含空白），無法符合 ' +
                    LIFE_COMMENT_CHAR_MIN +
                    '～' +
                    LIFE_COMMENT_CHAR_MAX +
                    ' 字。已自動重寫 ' +
                    LIFE_COMMENT_REVISE_MAX +
                    ' 次仍不符，請再按一次生成，或微調導師評語後重試。',
                teacherComment: teacherComment,
                level: 3,
                error: 'LENGTH_MISMATCH'
            };
        }

        // 獲取評語等級
        const level = processComment(teacherComment, '');
        Logger.log('評語等級: ' + level);

        return {
            success: true,
            textComment: generatedComment,
            teacherComment: teacherComment,
            level: level
        };
        
    } catch (error) {
        Logger.log("生成評語時出錯: " + error);
        Logger.log("錯誤堆疊: " + error.stack);
        
        let errorMessage = "評語生成失敗";
        if (error.message) {
            if (error.message.includes('API Key') || error.message.includes('未設置')) {
                errorMessage = "評語生成失敗：未設置 API Key，請先在上方輸入並儲存 API Key";
            } else {
                errorMessage = "評語生成失敗：" + error.message;
            }
        }
        
        return {
            success: false,
            textComment: errorMessage,
            teacherComment: teacherComment,
            level: 3,
            error: 'UNKNOWN_ERROR'
        };
    }
}

function uploadFile(fileData) {
    let tempFile = null;
    try {
        if (!fileData || !fileData.bytes || !fileData.name) {
            throw new Error('無效的文件數據');
        }

        tempFile = DriveApp.createFile(
            Utilities.newBlob(
                fileData.bytes,
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                fileData.name
            )
        );
        
        const url = "https://docs.google.com/spreadsheets/d/" + tempFile.getId() + "/export?format=csv";
        const response = UrlFetchApp.fetch(url, {
            method: 'get',
            headers: {
                'Authorization': 'Bearer ' + ScriptApp.getOAuthToken()
            },
            muteHttpExceptions: true
        });
        
        const content = response.getContentText('UTF-8');
        const rows = Utilities.parseCsv(content);
        const students = [];
        let studentIdPrefix = '';
        
        // 複製資料到工作表1
        const targetSpreadsheetId = '1feTTqBvaG34Tr74HoyA5dGQ3efDhrtdbyJQLRdMnmdc'; // 您的試算表 ID
        const targetSheet = SpreadsheetApp.openById(targetSpreadsheetId).getSheetByName('工作表1');
        
        // 清空工作表1的現有資料
        targetSheet.clear();
        
        // 寫入新資料
        if (rows.length > 0) {
            targetSheet.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
        }
        
        if (rows.length > 1 && rows[1][0]) {
            const classCode = rows[1][0].toString().trim();
            setGlobalClassCode(classCode);
            
            for (let i = 1; i < rows.length; i++) {
                const row = rows[i];
                if (row.length >= 4 && row[2]) {
                    const studentId = row[2].toString().trim();
                    if (studentId && studentId !== '#') {
                        studentIdPrefix = studentId.slice(0, -2);
                        PropertiesService.getScriptProperties().setProperty('studentIdPrefix', studentIdPrefix);
                        break;
                    }
                }
            }
        }
        
        for (let i = 1; i < rows.length; i++) {
            const row = rows[i];
            if (row.length >= 4) {
                let seatNo = row[1];
                let name = row[3];
                
                if (seatNo && name && seatNo !== '#') {
                    seatNo = String(seatNo).trim();
                    name = String(name).trim();
                    
                    if (seatNo && name) {
                        seatNo = seatNo.padStart(2, '0');
                        students.push(seatNo + " - " + name);
                    }
                }
            }
        }
        
        if (students.length === 0) {
            throw new Error('未找到學生資料');
        }
        
        return {
            success: true,
            fileName: fileData.name,
            classCode: getGlobalClassCode(),
            studentData: students.sort((a, b) => {
                const numA = parseInt(a.split('-')[0]);
                const numB = parseInt(b.split('-')[0]);
                return numA - numB;
            })
        };
        
    } catch(error) {
        console.error('Error:', error.message);
        return {
            success: false,
            error: '處理失敗：' + error.message
        };
    } finally {
        if (tempFile) {
            try {
                tempFile.setTrashed(true);
            } catch(e) {
                console.error('清理臨時文件失敗:', e);
            }
        }
    }
}

function downloadExcel(comments) {
    try {
        Logger.log("開始下載 Excel...");
        
        const spreadsheet = SpreadsheetApp.create("學生評語_" + new Date().toISOString().split('T')[0]);
        const sheet = spreadsheet.getActiveSheet();
        const headers = [
            "班級代碼", "座號", "學號", "姓名", 
            "文字描述評語", "日常生活表現", "校內外特殊表現", "導師評語"
        ];
        
        sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
        
        const classCode = getGlobalClassCode() || '308201';
        const studentIdPrefix = PropertiesService.getScriptProperties().getProperty('studentIdPrefix') || '11308';
        
        if (comments && comments.length > 0) {
            const rows = comments.map(comment => {
                const studentInfo = comment[0].split(' - ');
                const seatNo = studentInfo[0].padStart(2, '0');
                const name = studentInfo[1];
                const studentId = studentIdPrefix + seatNo;
                
                return [
                    classCode,
                    "'" + seatNo,
                    "'" + studentId,
                    name,
                    comment[2] || "",
                    comment[3] || "",
                    "",
                    comment[1] || ""
                ];
            });
            
            if (rows.length > 0) {
                sheet.getRange(2, 1, rows.length, headers.length).setValues(rows);
                sheet.getRange(2, 1, rows.length, 3).setNumberFormat("@");
            }
        }
        
        sheet.autoResizeColumns(1, headers.length);
        
        const url = `https://docs.google.com/spreadsheets/d/${spreadsheet.getId()}/export?format=xlsx`;
        
        return { success: true, url: url };
        
    } catch (error) {
        Logger.log("下載 Excel 時出錯: " + error);
        return { success: false, error: error.toString() };
    }
} 

function doGet(e) {
    return HtmlService.createHtmlOutputFromFile('index')
        .setTitle('學生評語系統')
        .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
} 

function combineResults(keywordLevel, gptLevel) {
    // 如果關鍵字判斷為極端值（1或5），優先採用關鍵字判斷
    if (keywordLevel === 1 || keywordLevel === 5) return keywordLevel;
    
    // 否則取兩種判斷的平均值，並四捨五入
    return Math.round((keywordLevel + gptLevel) / 2);
} 
// 從試算表讀取評語選項（替代版本）
function getCommentOptions() {
    try {
        Logger.log('開始執行 getCommentOptions');
        
        const spreadsheetId = '1feTTqBvaG34Tr74HoyA5dGQ3efDhrtdbyJQLRdMnmdc';
        
        try {
            const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
            const sheet = spreadsheet.getSheetByName('評語選項');
            
            if (!sheet) {
                throw new Error('找不到評語選項工作表');
            }
            
            // 讀取評語和對應的數值
            const lastRow = sheet.getLastRow();
            const data = sheet.getRange(`A2:B${lastRow}`).getValues();
            
            // 根據 B 欄數值分類評語
            const comments = {
                positive: [],
                neutral: [],
                negative: []
            };
            
            data.forEach(([comment, level]) => {
                // 確保評語不為空且有數值
                if (comment && comment.toString().trim() !== '' && level !== '') {
                    Logger.log(`評語 "${comment}" 的等級: ${level}`);
                    
                    // 根據 B 欄數值分類
                    if (level >= 4) {
                        comments.positive.push(comment);
                    } else if (level === 3) {
                        comments.neutral.push(comment);
                    } else {
                        comments.negative.push(comment);
                    }
                }
            });
            
            Logger.log('評語分類結果:', comments);
            return comments;
            
        } catch (error) {
            Logger.log('讀取試算表失敗:', error);
            // 如果讀取失敗，返回預設評語
            return {
                positive: [
                    '富正義感、有責任心',
                    '品行優良，堪為表率'
                ],
                neutral: [
                    '學習態度正常，表現平穩',
                    '生活常規尚可，待人和善'
                ],
                negative: [
                    '學習態度需加強',
                    '生活常規待改進'
                ]
            };
        }
        
    } catch (error) {
        Logger.log('getCommentOptions 執行失敗:', error);
        throw new Error('讀取評語選項失敗: ' + error.message);
    }
}
// 保存評語到工作表
function saveComments(commentsList) {
  try {
    console.log('===== 開始保存評語 =====');
    console.log('收到的評語列表:', JSON.stringify(commentsList, null, 2));
    
    const spreadsheetId = '1feTTqBvaG34Tr74HoyA5dGQ3efDhrtdbyJQLRdMnmdc';
    const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
    
    // 從「工作表1」讀取資料
    const sourceSheet = spreadsheet.getSheetByName('工作表1');
    if (!sourceSheet) {
      throw new Error('找不到「工作表1」');
    }
    
    // 讀取所有學生資料並記錄
    const sourceData = sourceSheet.getDataRange().getValues();
    const studentData = sourceData.slice(1).filter(row => row[1]);
    console.log('讀取到的學生資料:', studentData.map(student => `${student[1]}-${student[3]}`));
    
    // 檢查每個評語
    commentsList.forEach((comment, index) => {
      console.log(`評語 ${index + 1}:`, comment);
      const match = comment.student.match(/(\d+)\s*-\s*(.+)/);
      if (match) {
        console.log(`座號: ${match[1]}, 姓名: ${match[2]}`);
      }
    });
    
    // 獲取評語紀錄表
    const sheet = spreadsheet.getSheetByName('評語紀錄') || spreadsheet.insertSheet('評語紀錄');
    
    // 清空現有數據（保留標題行）
    if (sheet.getLastRow() > 1) {
      sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).clear();
    }
    
    // 設置標題行
    sheet.getRange(1, 1, 1, 8).setValues([['科別', '座號', '學號', '姓名', '文字描述評語', '日常生活表現', '內外特殊表現', '導師評語']]);
    
    // 準備新的數據陣列
    const newData = [];
    
    // 遍歷每個學生資料並記錄匹配狀況
    studentData.forEach(student => {
      const seatNo = student[1].toString().padStart(2, '0');  // 確保座號是兩位數
      
      // 尋找此學生的評語
      const comment = commentsList.find(c => {
        const match = c.student.match(/(\d+)\s*-\s*(.+)/);
        return match && match[1].padStart(2, '0') === seatNo;
      });
      
      if (comment) {
        console.log(`找到學生 ${seatNo} 的評語:`, comment);
      } else {
        console.log(`未找到學生 ${seatNo} 的評語`);
      }
      
      // 添加到新數據陣列
      newData.push([
        student[0] || '308201',    // 科別
        seatNo,                    // 座號
        student[2],                // 學號
        student[3],                // 姓名
        comment ? comment.textComment : '',    // 文字描述評語
        comment ? comment.level : '',          // 日常生活表現
        '',                                    // 內外特殊表現（空白）
        comment ? comment.teacherComment : ''   // 導師評語
      ]);
    });
    
    // 寫入所有數據
    if (newData.length > 0) {
      sheet.getRange(2, 1, newData.length, 8).setValues(newData);
      console.log('寫入數據完成，總行數:', newData.length);
      console.log('實際寫入評語數:', newData.filter(row => row[4] !== '').length);
    }
    
    return { 
      success: true, 
      commentsCount: commentsList.length,
      rowsWritten: newData.length,
      savedComments: newData.filter(row => row[4] !== '').length
    };
  } catch (error) {
    console.error('保存評語失敗:', error);
    return { 
      success: false, 
      error: error.toString(),
      commentsReceived: commentsList ? commentsList.length : 0 
    };
  }
}
function getStudentData() {
  try {
    const spreadsheetId = '1feTTqBvaG34Tr74HoyA5dGQ3efDhrtdbyJQLRdMnmdc'; // 你的試算表 ID
    const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
    const sheet = spreadsheet.getSheetByName('工作表1');
    
    if (!sheet) {
      throw new Error('找不到工作表1');
    }

    const data = sheet.getDataRange().getValues();
    const headers = data[0];
    
    // 找到必要欄位的索引
    const classCodeIndex = headers.indexOf('班級代碼');
    const seatNoIndex = headers.indexOf('座號');
    const studentIdIndex = headers.indexOf('學號');
    const nameIndex = headers.indexOf('姓名');

    if (classCodeIndex === -1 || seatNoIndex === -1 || 
        studentIdIndex === -1 || nameIndex === -1) {
      throw new Error('找不到必要的欄位');
    }

    // 處理學生資料
    return data.slice(1)
      .filter(row => row[nameIndex]) // 過濾空白行
      .map(row => ({
        classCode: row[classCodeIndex],
        seatNo: row[seatNoIndex].toString(),
        studentId: row[studentIdIndex],
        name: row[nameIndex]
      }))
      .sort((a, b) => Number(a.seatNo) - Number(b.seatNo)); // 按座號排序

  } catch (error) {
    Logger.log('讀取學生資料失敗：' + error);
    throw error;
  }
}
function getStudentById(seatNo) {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getActiveSheet();
    
    // 取得所有資料
    const data = sheet.getDataRange().getValues();
    
    // 移除前導零並轉換為數字
    const searchSeatNo = parseInt(seatNo, 10);
    Logger.log('搜尋座號：' + searchSeatNo);
    
    // 尋找符合座號的資料（跳過標題列）
    for (let i = 1; i < data.length; i++) {
      // 將表格中的座號轉換為數字
      const currentSeatNo = parseInt(data[i][1], 10); // 改用第二欄（索引1）的座號
      
      if (currentSeatNo === searchSeatNo) {
        const studentData = {
          studentId: data[i][2] ? data[i][2].toString().trim() : '' // 第三欄（索引2）是學號
        };
        Logger.log('找到學生資料：' + JSON.stringify(studentData));
        return studentData;
      }
    }
    
    Logger.log(`找不到座號 ${searchSeatNo} 的資料`);
    return null;
    
  } catch (error) {
    Logger.log('發生錯誤：' + error.toString());
    return null;
  }
}
function getClassCode() {
    try {
        const spreadsheetId = '1feTTqBvaG34Tr74HoyA5dGQ3efDhrtdbyJQLRdMnmdc';
        const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
        const sheet = spreadsheet.getSheetByName('工作表1');
        return sheet.getRange('A2').getValue() || '308201';
    } catch (error) {
        Logger.log('獲取班級代碼失敗:', error);
        return '308201';
    }
}