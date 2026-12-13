/**
 * RAGService Unit Tests
 * Tests 7-step pipeline: Reformulate → Embed → Hybrid Search → RRF → CoPurchase → Personalize → Generate
 */

jest.mock('../../../../shared/common/logger', () => ({
    info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn()
}));

const RAGService = require('../../src/services/rag.service');

describe('RAGService', () => {
    let ragService;
    let mockKnowledgeRepo, mockCopurchaseRepo, mockEmbeddingClient;
    let mockHfClient, mockApiClient, mockReformulator;

    // Reusable test fixtures
    const MOCK_VECTOR = new Array(768).fill(0.01);
    const MOCK_SEMANTIC_RESULTS = [
        { product_id: 42, store_id: 1, content: 'Sản phẩm "Bia Tiger"', category_name: 'Đồ uống', unit_price: 15000, is_in_stock: true, quantity_on_shelf: 24, score: 0.92 },
        { product_id: 55, store_id: 1, content: 'Sản phẩm "Bia Heineken"', category_name: 'Đồ uống', unit_price: 22000, is_in_stock: true, quantity_on_shelf: 18, score: 0.88 },
        { product_id: 60, store_id: 1, content: 'Sản phẩm "Coca Cola"', category_name: 'Nước giải khát', unit_price: 12000, is_in_stock: true, quantity_on_shelf: 30, score: 0.75 }
    ];
    const MOCK_KEYWORD_RESULTS = [
        { product_id: 42, store_id: 1, content: 'Sản phẩm "Bia Tiger"', category_name: 'Đồ uống', unit_price: 15000, is_in_stock: true, quantity_on_shelf: 24, score: 0.95 },
        { product_id: 70, store_id: 1, content: 'Sản phẩm "Tiger Crystal"', category_name: 'Đồ uống', unit_price: 18000, is_in_stock: true, quantity_on_shelf: 12, score: 0.80 }
    ];

    beforeEach(() => {
        mockKnowledgeRepo = {
            searchSemantic: jest.fn().mockResolvedValue(MOCK_SEMANTIC_RESULTS),
            searchKeyword: jest.fn().mockResolvedValue(MOCK_KEYWORD_RESULTS)
        };

        mockCopurchaseRepo = {
            getRelatedProducts: jest.fn().mockResolvedValue([
                { product_id_b: 99, co_purchase_count: 8 }
            ])
        };

        mockEmbeddingClient = {
            embed: jest.fn().mockResolvedValue(MOCK_VECTOR)
        };

        mockHfClient = {
            client: {
                chatCompletion: jest.fn().mockResolvedValue({
                    choices: [{ message: { content: 'Chào bạn! Mình gợi ý Bia Tiger 15.000đ.' } }]
                })
            },
            model: 'test-model'
        };

        mockApiClient = {
            getCustomerProfile: jest.fn().mockResolvedValue({
                success: true,
                data: { customerType: 'vip', totalSpent: 6000000 }
            }),
            getProductsByIds: jest.fn().mockResolvedValue({
                success: true,
                data: { products: [] }
            }),
            getInventoryPublicSummary: jest.fn().mockResolvedValue({
                success: true,
                data: []
            })
        };

        mockReformulator = {
            reformulate: jest.fn().mockImplementation(msg => msg)
        };

        ragService = new RAGService({
            knowledgeRepo: mockKnowledgeRepo,
            copurchaseRepo: mockCopurchaseRepo,
            embeddingClient: mockEmbeddingClient,
            hfClient: mockHfClient,
            apiClient: mockApiClient,
            reformulator: mockReformulator
        });
    });

    // ── RRF Algorithm ─────────────────────────────────

    describe('_reciprocalRankFusion', () => {
        it('should give highest score to items appearing in both lists', () => {
            const fused = ragService._reciprocalRankFusion(MOCK_SEMANTIC_RESULTS, MOCK_KEYWORD_RESULTS);

            // Product 42 appears in both → highest score
            const product42 = fused.find(r => r.product_id === 42);
            const product55 = fused.find(r => r.product_id === 55);

            expect(product42.rrf_score).toBeGreaterThan(product55.rrf_score);
        });

        it('should rank single-list items lower than dual-list items', () => {
            const fused = ragService._reciprocalRankFusion(MOCK_SEMANTIC_RESULTS, MOCK_KEYWORD_RESULTS);

            const dualItem = fused.find(r => r.product_id === 42);  // In both
            const singleItem = fused.find(r => r.product_id === 60); // Only semantic

            expect(dualItem.rrf_score).toBeGreaterThan(singleItem.rrf_score);
        });

        it('should return empty array for empty inputs', () => {
            const fused = ragService._reciprocalRankFusion([], []);
            expect(fused).toEqual([]);
        });

        it('should apply k=60 parameter correctly', () => {
            const single = [{ product_id: 1, store_id: 1 }];
            const fused = ragService._reciprocalRankFusion(single, []);

            // rank=0 → score = 1/(60+0+1) = 1/61
            expect(fused[0].rrf_score).toBeCloseTo(1 / 61, 6);
        });
    });

    // ── Pipeline ──────────────────────────────────────

    describe('recommend (full pipeline)', () => {
        it('should complete 7-step pipeline and return products', async () => {
            const result = await ragService.recommend('Gợi ý bia ngon', 1, 100, []);

            // Step 1: reformulate called
            expect(mockReformulator.reformulate).toHaveBeenCalledWith('Gợi ý bia ngon', []);

            // Step 2: embed called
            expect(mockEmbeddingClient.embed).toHaveBeenCalled();

            // Step 3: both searches called in parallel
            expect(mockKnowledgeRepo.searchSemantic).toHaveBeenCalledWith(MOCK_VECTOR, 1, 30);
            expect(mockKnowledgeRepo.searchKeyword).toHaveBeenCalledWith('bia ngon', 1, 30);

            // Step 5: co-purchase called
            expect(mockCopurchaseRepo.getRelatedProducts).toHaveBeenCalled();

            // Step 6: personalization called
            expect(mockApiClient.getCustomerProfile).toHaveBeenCalledWith(100);

            // Output structure
            expect(result.content).toBeDefined();
            expect(result.productIds).toEqual(expect.arrayContaining([42]));
            expect(result.products.length).toBeGreaterThan(0);
            expect(result.metadata.totalLatencyMs).toBeDefined();
        });

        it('should return noResults when hybrid search finds nothing', async () => {
            mockKnowledgeRepo.searchSemantic.mockResolvedValue([]);
            mockKnowledgeRepo.searchKeyword.mockResolvedValue([]);

            const result = await ragService.recommend('XYZ không tồn tại', 1);

            expect(result.productIds).toEqual([]);
            expect(result.content).toContain('không tìm thấy');
        });

        it('should handle embedding error gracefully', async () => {
            mockEmbeddingClient.embed.mockRejectedValue(new Error('ONNX Runtime error'));

            const result = await ragService.recommend('Test error', 1);

            expect(result.content).toContain('sự cố');
            expect(result.productIds).toEqual([]);
            expect(result.metadata.error).toBe('ONNX Runtime error');
        });

        it('should record latency for each step in metadata', async () => {
            const result = await ragService.recommend('Gợi ý bia', 1);

            expect(result.metadata.steps.reformulation).toHaveProperty('latencyMs');
            expect(result.metadata.steps.embedding).toHaveProperty('latencyMs');
            expect(result.metadata.steps.search).toHaveProperty('latencyMs');
            expect(result.metadata.steps.fusion).toHaveProperty('top5Scores');
            expect(result.metadata.steps.generation).toHaveProperty('latencyMs');
        });

        it('should extract product names from content field', async () => {
            const result = await ragService.recommend('Gợi ý bia', 1);

            const tigerProduct = result.products.find(p => p.id === 42);
            expect(tigerProduct.name).toBe('Bia Tiger');
        });
    });

    // ── Co-purchase ───────────────────────────────────

    describe('_getCoPurchaseContext', () => {
        it('should lookup related products for top 3 only', async () => {
            const top5 = MOCK_SEMANTIC_RESULTS.slice(0, 5);
            await ragService._getCoPurchaseContext(top5, 1);

            // Should only lookup first 3 products (slice(0, 3))
            expect(mockCopurchaseRepo.getRelatedProducts).toHaveBeenCalledTimes(3);
        });

        it('should return empty array when copurchaseRepo is null', async () => {
            ragService.copurchaseRepo = null;
            const result = await ragService._getCoPurchaseContext(MOCK_SEMANTIC_RESULTS, 1);
            expect(result).toEqual([]);
        });
    });

    // ── Personalization ───────────────────────────────

    describe('_getPersonalizationContext', () => {
        it('should return VIP prompt for VIP customer', async () => {
            const ctx = await ragService._getPersonalizationContext(100);
            expect(ctx.type).toBe('vip');
            expect(ctx.prompt).toContain('VIP');
        });

        it('should return wholesale prompt for wholesale customer', async () => {
            mockApiClient.getCustomerProfile.mockResolvedValue({
                success: true,
                data: { customerType: 'wholesale', totalSpent: 2000000 }
            });

            const ctx = await ragService._getPersonalizationContext(200);
            expect(ctx.type).toBe('wholesale');
            expect(ctx.prompt).toContain('sỉ');
        });

        it('should return retail default when no customerId', async () => {
            const ctx = await ragService._getPersonalizationContext(null);
            expect(ctx.type).toBe('retail');
            expect(mockApiClient.getCustomerProfile).not.toHaveBeenCalled();
        });

        it('should fallback to retail on API failure', async () => {
            mockApiClient.getCustomerProfile.mockRejectedValue(new Error('Connection refused'));

            const ctx = await ragService._getPersonalizationContext(100);
            expect(ctx.type).toBe('retail');
        });
    });

    // ── Generation ────────────────────────────────────

    describe('_generateResponse', () => {
        it('should include product data in system prompt', async () => {
            await ragService._generateResponse('Gợi ý bia', 'Gợi ý bia', MOCK_SEMANTIC_RESULTS, [], { type: 'retail', prompt: '' });

            const callArgs = mockHfClient.client.chatCompletion.mock.calls[0][0];
            const systemPrompt = callArgs.messages[0].content;

            expect(systemPrompt).toContain('Bia Tiger');
            expect(systemPrompt).toContain('15.000');
        });

        it('should include co-purchase data in prompt when available', async () => {
            const coPurchaseData = [{
                productId: 42,
                productName: 'Bia Tiger',
                relatedProducts: [{ product_id_b: 99, co_purchase_count: 8 }]
            }];

            await ragService._generateResponse('Gợi ý bia', 'Gợi ý bia', MOCK_SEMANTIC_RESULTS, coPurchaseData, { type: 'retail', prompt: '' });

            const callArgs = mockHfClient.client.chatCompletion.mock.calls[0][0];
            const systemPrompt = callArgs.messages[0].content;

            expect(systemPrompt).toContain('mua kèm');
        });

        it('should return fallback when LLM fails', async () => {
            mockHfClient.client.chatCompletion.mockRejectedValue(new Error('Rate limited'));

            const result = await ragService._generateResponse('Test', 'Test', MOCK_SEMANTIC_RESULTS, [], { type: 'retail', prompt: '' });

            expect(result.content).toContain('Bia Tiger');
            expect(result.content).toContain('15.000');
        });

        it('should use VIP greeting in fallback for VIP customers', () => {
            const response = ragService._buildFallbackResponse(MOCK_SEMANTIC_RESULTS, { type: 'vip' });
            expect(response).toContain('VIP');
        });
    });

    describe('Product-Response Sync Filter (Option A)', () => {
        let testProducts;

        beforeEach(() => {
            testProducts = [
                { product_id: 1, store_id: 1, content: 'Sản phẩm "Gia vị nêm sẵn lẩu Thái Barona 80g"', category_name: 'Gia vị', unit_price: 16000, is_in_stock: true, quantity_on_shelf: 299, score: 0.9 },
                { product_id: 2, store_id: 1, content: 'Sản phẩm "Chả lụa heo G Kitchen đòn 500g"', category_name: 'Thực phẩm', unit_price: 95000, is_in_stock: true, quantity_on_shelf: 300, score: 0.9 },
                { product_id: 3, store_id: 1, content: 'Sản phẩm "Gạo thơm Lài Miên túi 5kg"', category_name: 'Gạo', unit_price: 110000, is_in_stock: true, quantity_on_shelf: 300, score: 0.9 },
                { product_id: 4, store_id: 1, content: 'Sản phẩm "Snack khoai tây Lay\'s vị Tự nhiên"', category_name: 'Snack', unit_price: 12000, is_in_stock: true, quantity_on_shelf: 300, score: 0.9 },
                { product_id: 5, store_id: 1, content: 'Sản phẩm "Nước tương Chinsu tỏi ớt 250ml"', category_name: 'Nước chấm', unit_price: 15000, is_in_stock: true, quantity_on_shelf: 300, score: 0.9 }
            ];
            mockKnowledgeRepo.searchSemantic.mockResolvedValue(testProducts);
            mockKnowledgeRepo.searchKeyword.mockResolvedValue([]);
        });

        it('should sync and only return products mentioned in LLM text (full match)', async () => {
            mockHfClient.client.chatCompletion.mockResolvedValue({
                choices: [{ message: { content: 'Chào bạn! Mình gợi ý bạn dùng Gia vị nêm sẵn lẩu Thái Barona 80g và Chả lụa heo G Kitchen đòn 500g.' } }]
            });

            const result = await ragService.recommend('gợi ý đồ nấu lẩu', 1, null, []);
            expect(result.productIds).toEqual([1, 2]);
            expect(result.products.map(p => p.id)).toEqual([1, 2]);
        });

        it('should handle Vietnamese accent normalization properly', async () => {
            // content has "lẩu thái" and "chả lụa heo" without accents or different accent style
            // LLM answer writes: "gia vi nem san lau thai barona 80g và cha lua heo g kitchen" (no accents / typed with Telex differences)
            mockHfClient.client.chatCompletion.mockResolvedValue({
                choices: [{ message: { content: 'Chào bạn! gợi ý gia vi nem san lau thai barona 80g và cha lua heo g kitchen.' } }]
            });

            const result = await ragService.recommend('gợi ý đồ nấu lẩu', 1, null, []);
            expect(result.productIds).toEqual([1, 2]);
        });

        it('should handle partial match (>=3 words)', async () => {
            // LLM writes short name "Gia vị nêm sẵn lẩu" or "Chả lụa heo" instead of full catalog name
            mockHfClient.client.chatCompletion.mockResolvedValue({
                choices: [{ message: { content: 'Gợi ý Gia vị nêm sẵn lẩu và Chả lụa heo.' } }]
            });

            const result = await ragService.recommend('gợi ý', 1, null, []);
            expect(result.productIds).toEqual([1, 2]);
        });

        it('should require trigram (>=3 words) and fallback to top 3 when LLM uses only 2-word bigram', async () => {
            // syncProductsWithResponse checks full name or first 3 words (rag.service.js:69-75);
            // "Gạo thơm" (2 words) does not match trigram "gạo thơm lài", so it falls back to top 3 [3, 1, 2]
            // where product #3 is ranked first by Step 4.2 title boost on keyword "gạo".
            mockHfClient.client.chatCompletion.mockResolvedValue({
                choices: [{ message: { content: 'Tôi đề xuất bạn mua Gạo thơm.' } }]
            });

            const result = await ragService.recommend('gợi ý gạo', 1, null, []);
            expect(result.productIds).toEqual([3, 1, 2]);
        });

        it('should match trigram (>=3 words) phrases and preserve mention order in LLM text', async () => {
            // Product #5 trigram "nuoc tuong chinsu", product #3 trigram "gao thom lai"
            mockHfClient.client.chatCompletion.mockResolvedValue({
                choices: [{ message: { content: 'Bạn thử Nước tương Chinsu trước rồi lấy thêm Gạo thơm Lài nhé.' } }]
            });

            const result = await ragService.recommend('gợi ý', 1, null, []);
            expect(result.productIds).toEqual([5, 3]);
        });

        it('should skip risky single-word match to avoid false positive (fallback top 3 with Step 4.2 title order)', async () => {
            // Text mentions "Nước suối" which has single token "Nước"; neither full name nor >=3-word trigram
            // matches product #5 ("Nước tương Chinsu tỏi ớt 250ml"), so syncProductsWithResponse returns top 3.
            // Step 4.2 title boost puts product #5 first on query "nước", yielding [5, 1, 2] instead of [5].
            mockHfClient.client.chatCompletion.mockResolvedValue({
                choices: [{ message: { content: 'Uống nước suối cho mát.' } }]
            });

            const result = await ragService.recommend('nước', 1, null, []);
            expect(result.productIds).toHaveLength(3);
            expect(result.productIds).toEqual([5, 1, 2]);
        });

        it('should fallback to top 3 products if 0 matches found', async () => {
            mockHfClient.client.chatCompletion.mockResolvedValue({
                choices: [{ message: { content: 'Xin lỗi, không có gợi ý nào liên quan.' } }]
            });

            const result = await ragService.recommend('gợi ý', 1, null, []);
            expect(result.productIds.length).toBe(3);
            expect(result.productIds).toEqual([1, 2, 3]);
        });

        it('should enrich products with images from Catalog API if available', async () => {
            mockHfClient.client.chatCompletion.mockResolvedValue({
                choices: [{ message: { content: 'Chào bạn! Gia vị nêm sẵn lẩu Thái Barona 80g ngon.' } }]
            });
            mockApiClient.getProductsByIds.mockResolvedValue({
                success: true,
                data: {
                    products: [
                        { id: 1, name: 'Gia vị nêm sẵn lẩu Thái Barona 80g', image: 'https://images.com/barona.jpg' }
                    ]
                }
            });

            const result = await ragService.recommend('lẩu thái', 1, null, []);
            expect(result.productIds).toEqual([1]);
            expect(result.products[0].image).toBe('https://images.com/barona.jpg');
        });

        it('should enrich products with isPerishable attribute from Catalog API if available', async () => {
            mockHfClient.client.chatCompletion.mockResolvedValue({
                choices: [{ message: { content: 'Chào bạn! Gia vị nêm sẵn lẩu Thái Barona 80g ngon.' } }]
            });
            mockApiClient.getProductsByIds.mockResolvedValue({
                success: true,
                data: {
                    products: [
                        { id: 1, name: 'Gia vị nêm sẵn lẩu Thái Barona 80g', isPerishable: true }
                    ]
                }
            });

            const result = await ragService.recommend('lẩu thái', 1, null, []);
            expect(result.productIds).toEqual([1]);
            expect(result.products[0].isPerishable).toBe(true);
        });

        it('should enrich products with discountPercentage and calculate finalPrice from Inventory API public summary', async () => {
            mockHfClient.client.chatCompletion.mockResolvedValue({
                choices: [{ message: { content: 'Chào bạn! Gia vị nêm sẵn lẩu Thái Barona 80g chỉ 12.800đ (nhờ giảm giá 20% từ giá gốc 16.000đ).' } }]
            });
            mockApiClient.getProductsByIds.mockResolvedValue({
                success: true,
                data: {
                    products: [
                        { id: 1, name: 'Gia vị nêm sẵn lẩu Thái Barona 80g', unitPrice: 16000 }
                    ]
                }
            });
            mockApiClient.getInventoryPublicSummary.mockResolvedValue({
                success: true,
                data: [
                    { productId: 1, discountPercentage: 20, quantityOnShelf: 299 }
                ]
            });

            const result = await ragService.recommend('lẩu thái', 1, null, []);
            expect(result.productIds).toEqual([1]);
            expect(result.products[0].discountPercentage).toBe(20);
            expect(result.products[0].finalPrice).toBe(12800);
        });
    });

    // ── Keyword Matching & General Query Gating ──────────

    describe('Keyword Matching & Intent Gating', () => {
        it('should NOT trigger early anchor for partial word matches (e.g. "các" matching "cá")', async () => {
            const result = await ragService.recommend('Gợi ý cho tôi các loại đồ ăn', 1, null, [], { isTransactional: true });

            // "các" contains "cá" but should NOT trigger "cá" category (Hải sản / Thực phẩm đông lạnh)
            expect(mockKnowledgeRepo.searchSemantic).toHaveBeenCalledWith(expect.any(Array), 1, 30);
        });

        it('should trigger early anchor for exact word matches (e.g. "cá")', async () => {
            await ragService.recommend('Tôi muốn mua cá', 1, null, [], { isTransactional: true });

            // "cá" maps to category array cats from CATEGORY_KEYWORD_MAP (rag.service.js:183-194)
            expect(mockKnowledgeRepo.searchSemantic).toHaveBeenCalledWith(
                expect.any(Array), 1, 30, ['Cá, hải sản', 'Cá hộp', 'Cá mắm, dưa mắm']
            );
        });
    });

    describe('_buildFallbackResponse (fallback field normalization)', () => {
        it('supports camelCase hydrated products without undefined (còn 7 trên kệ)', () => {
            const reply = ragService._buildFallbackResponse(
                [
                    {
                        id: 101,
                        name: 'Sữa tươi Vinamilk 1L',
                        unitPrice: 32000,
                        quantityOnShelf: 7
                    }
                ],
                { type: 'retail' }
            );

            expect(reply).toContain('Sữa tươi Vinamilk 1L');
            expect(reply).toContain('còn 7 trên kệ');
            expect(reply).toContain(`${Number(32000).toLocaleString('vi-VN')}đ`);
            expect(reply).not.toContain('undefined');
        });

        it('supports snake_case knowledge rows cleanly', () => {
            const reply = ragService._buildFallbackResponse(
                [
                    {
                        product_id: 202,
                        content: 'Sản phẩm "Mì Hảo Hảo tôm chua cay" thuộc danh mục Mì gói',
                        unit_price: 4500,
                        quantity_on_shelf: 15
                    }
                ],
                { type: 'vip' }
            );

            expect(reply).toContain('Mì Hảo Hảo tôm chua cay');
            expect(reply).toContain('còn 15 trên kệ');
            expect(reply).toContain(`${Number(4500).toLocaleString('vi-VN')}đ`);
            expect(reply).not.toContain('undefined');
        });

        it('falls back safely when content, name, price, and stock are missing', () => {
            const reply = ragService._buildFallbackResponse(
                [{ id: 303 }],
                undefined
            );

            expect(reply).toContain('Sản phẩm #303');
            expect(reply).toContain('còn 0 trên kệ');
            expect(reply).toContain('0đ');
            expect(reply).not.toContain('undefined');
        });
    });
});
