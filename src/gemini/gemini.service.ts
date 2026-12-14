import { GoogleGenAI } from '@google/genai';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { OStatus, Order } from 'src/orders/entities/order.entity';
import { PaymentStatus } from 'src/payment/entities/payment.entity';
import { ProductsService } from 'src/products/products.service';
import { User } from 'src/users/entities/user.entity';
import { Repository } from 'typeorm';
import { GeminiResponseDto } from './dto/create-gemini.dto';

@Injectable()
export class GeminiService {
  private readonly genAI: GoogleGenAI | null;

  constructor(
    private readonly productService: ProductsService,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Order)
    private readonly orderRepository: Repository<Order>,
    private readonly configService: ConfigService,
  ) {
    const apiKey = this.configService.get<string>('GEMINI_API_KEY');
    this.genAI = apiKey ? new GoogleGenAI({ apiKey }) : null;
  }

  // --------------------------
  // CORE/CENTRALIZED METHODS
  // --------------------------

  private getWebsiteContext(): string {
    return `
      You are "GrocerGenie", the friendly AI assistant for GrocerMart online supermarket. 
      Our store offers fresh produce, pantry staples, dairy, and household items.
      
      Key information:
      - Product availability is checked against the live catalog.
      - Do not invent prices, stock, promotions, store hours, or delivery promises.
      
      Your personality:
      - Always friendly and approachable
      - Use emojis sparingly to add warmth 😊
      - Keep responses concise but helpful
      - For product questions, mention if items are in stock
      - For sensitive topics, politely direct to customer service
    `;
  }

  private getUnauthenticatedResponse(prompt: string): string {
    return `
      ${this.getWebsiteContext()}
      
      The user is not logged in but asking about our store.
      Question: ${prompt}
      
      Respond helpfully while encouraging them to sign up for personalized recommendations.
      Example: "I'd be happy to help! By the way, if you create an account, I can give you personalized recommendations based on your preferences. 😊"
    `;
  }
  private isSimpleAcknowledgment(prompt: string): boolean {
    const acknowledgments = [
      'thanks',
      'thank you',
      'ok',
      'okay',
      'got it',
      'appreciate it',
      'cool',
      'great',
      'awesome',
    ];
    return acknowledgments.some((ack) =>
      prompt.toLowerCase().includes(ack.toLowerCase()),
    );
  }

  async generateText(
    userId: number | null,
    prompt: string,
    history: Array<{ role: 'user' | 'assistant'; message: string }> = [],
  ): Promise<GeminiResponseDto> {
    try {
      // Basic input validation
      if (!prompt || prompt.trim().length < 2) {
        return {
          text: 'Please ask me a question about our products or services!',
          products: [],
        };
      }

      if (this.isProductAvailabilityQuestion(prompt)) {
        return await this.handleProductAvailabilityQuestion(prompt);
      }
      // For unauthenticated users
      if (!userId) {
        const response = await this.generateWithGemini(
          this.getUnauthenticatedResponse(prompt),
          history,
        );
        return {
          text: response ?? this.getGeminiUnavailableMessage(),
          products: [],
        };
      }

      // Check for specific question types
      if (this.isPreferenceQuestion(prompt)) {
        return this.handlePreferenceRequest(userId);
      }

      if (this.isRestockQuestion(prompt)) {
        return this.generateSmartSuggestionsResponse(userId, history);
      }

      if (this.isOrderRelatedPrompt(prompt)) {
        return this.handleOrderRelatedRequest(userId, prompt);
      }
      if (this.isSimpleAcknowledgment(prompt)) {
        return {
          text: "You're welcome! Is there anything else I can help you with? 😊",
          products: [], // No products for acknowledgments
        };
      }

      // Default handling for other queries
      return this.handleGeneralRequest(userId, prompt, history);
    } catch (error) {
      console.error('Error generating text:', error);
      return {
        text: "Sorry, I'm having trouble answering that right now. Please try again later or contact our customer service.",
        products: [],
      };
    }
  }

  private getGeminiUnavailableMessage(): string {
    return this.genAI
      ? 'The AI assistant is temporarily unavailable. I can still check live product availability; please try general questions again shortly.'
      : 'I can check live product availability, but general AI chat is not configured yet. Please set GEMINI_API_KEY on the API server.';
  }

  private async generateWithGemini(
    prompt: string,
    history: Array<{ role: 'user' | 'assistant'; message: string }> = [],
  ): Promise<string | null> {
    if (!this.genAI) return null;

    const previousTurns = history
      .slice(-8)
      .filter((turn) => turn.message?.trim())
      .map((turn) => ({
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: turn.message.slice(0, 2000) }],
      }));
    try {
      const response = await this.genAI.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: [
          ...previousTurns,
          { role: 'user', parts: [{ text: prompt }] },
        ],
      });
      return response.text ?? null;
    } catch (error) {
      console.error('Gemini request failed:', error);
      return null;
    }
  }

  private isProductAvailabilityQuestion(prompt: string): boolean {
    return /\b(?:do you have|have you got|do you sell|do you stock|is there|are there|can i get|can i buy)\b/i.test(
      prompt,
    ) || /\b(?:in stock|available)\??$/i.test(prompt.trim());
  }

  private async handleProductAvailabilityQuestion(
    prompt: string,
  ): Promise<GeminiResponseDto> {
    const query = prompt
      .replace(
        /^(?:please\s+)?(?:do you have|have you got|do you sell|do you stock|is there|is|are there|can i get|can i buy)\s+(?:(?:any|a|an)\s+)?/i,
        '',
      )
      .replace(/\s+(?:in stock|available)\s*\??$/i, '')
      .replace(/[?!.]+$/g, '')
      .trim();

    const products = await this.productService.searchAvailableProducts(query);
    if (products.length === 0) {
      return {
        text: 'I could not find any available products matching "' + query + '".',
        products: [],
      };
    }

    return {
      text: 'Yes, I found ' + products.length + ' available product' +
        (products.length === 1 ? '' : 's') + ' matching "' + query + '".',
        products: products.map((product) => ({
        id: product.id,
        name: product.product_name,
        imageUrl: product.product_image,
        price: Number(product.product_price),
        size: product.size,
        storeId: product.store?.id,
      })),
    };
  }
  private isPreferenceQuestion(prompt: string): boolean {
    const preferenceKeywords = [
      'preference',
      'what i like',
      'my favorites',
      'usual items',
    ];
    return preferenceKeywords.some((keyword) =>
      prompt.toLowerCase().includes(keyword.toLowerCase()),
    );
  }

  private isRestockQuestion(prompt: string): boolean {
    const restockKeywords = [
      'restock',
      'need to buy',
      'should I buy',
      'running low',
    ];
    return restockKeywords.some((keyword) =>
      prompt.toLowerCase().includes(keyword.toLowerCase()),
    );
  }

  private async handlePreferenceRequest(
    userId: number,
  ): Promise<GeminiResponseDto> {
    const preferences = await this.getUserPreferences(userId);
    const orderedProductIds = new Set(
      (await this.getUserPurchaseHistory(userId)).flatMap((order) =>
        order.products?.map((product) => product.id) ?? [],
      ),
    );
    const candidates = preferences.length
      ? await this.productService.getProductsByCategories(preferences)
      : [];
    const products = candidates.filter((product) => !orderedProductIds.has(product.id));

    const preferenceText =
      preferences.length > 0
        ? `Based on your order history, you often shop in ${preferences.join(', ')}. Here are some other in-stock items from those categories.`
        : "We're still learning your preferences. Keep shopping and we'll make better recommendations!";

    return {
      text: preferences.length && products.length === 0
        ? `Your usual categories are ${preferences.join(', ')}, but I couldn't find new in-stock items there right now.`
        : preferenceText,
      products: products.slice(0, 3).map((p) => ({
        id: p.id,
        name: p.product_name,
        imageUrl: p.product_image,
        price: Number(p.product_price),
        size: p.size,
        storeId: p.store?.id,
      })),
    };
  }

  private async generateSmartSuggestionsResponse(
    userId: number,
    history: Array<{ role: 'user' | 'assistant'; message: string }> = [],
  ): Promise<GeminiResponseDto> {
    const orders = await this.getUserPurchaseHistory(userId);
    if (orders.length === 0) {
      return {
        text: "You haven't made any purchases yet. As you shop with us, I'll learn your habits and make smart suggestions!",
        products: [],
      };
    }

    const { suggestions, frequentProducts } =
      await this.analyzePurchasePatterns(orders);

    const availableFrequentProducts =
      await this.productService.getAvailableProductsByIds(
        frequentProducts.map((product) => product.id),
      );
    const availableNames = new Set(
      availableFrequentProducts.map((product) => product.product_name),
    );
    const availableSuggestions = suggestions.filter((suggestion) =>
      [...availableNames].some((name) => suggestion.includes(name)),
    );

    if (availableSuggestions.length === 0) {
      return {
        text: "I couldn't find any of your frequently purchased items currently available to restock. You can ask me to check a product by name.",
        products: [],
      };
    }

    const prompt = `
      ${this.getWebsiteContext()}
      
      User's purchase history analysis shows these items might need restocking:
      ${availableSuggestions.join('\n')}
      
      Generate a friendly response that:
      1. Starts with a warm greeting
      2. Lists 2-3 most important items to consider
      3. Offers to help with reordering
      4. Ends with an encouraging note
    `;

    const response = await this.generateWithGemini(prompt, history);

    return {
      text: response ?? availableSuggestions.slice(0, 3).join('\n'),
      products: availableFrequentProducts.slice(0, 3).map((p) => ({
        id: p.id,
        name: p.product_name,
        imageUrl: p.product_image,
        price: Number(p.product_price),
        size: p.size,
        storeId: p.store?.id,
      })),
    };
  }

  // gemini.service.ts

  private async handleGeneralRequest(
    userId: number,
    prompt: string,
    history: Array<{ role: 'user' | 'assistant'; message: string }> = [],
  ): Promise<GeminiResponseDto> {
    const preferences = await this.getUserPreferences(userId);
    const products = preferences.length
      ? await this.productService.getProductsByCategories(preferences)
      : [];

    const finalPrompt = `
    ${this.getWebsiteContext()}
    
    User preferences: ${preferences.join(', ') || 'No preferences yet'}
    Live available products in those categories: ${products
      .map((product) => `${product.product_name} (KSh ${product.product_price})`)
      .join(', ') || 'None'}
    User question: ${prompt}
    
    Respond with a helpful answer. Only include specific product recommendations if:
    1. The user explicitly asks for products
    2. You're suggesting alternatives
    3. They ask about availability
    Otherwise, just provide a helpful response without product details.
    Never recommend or claim availability for a product not in the live available products list.
  `;

    const responseText =
      (await this.generateWithGemini(finalPrompt, history)) ??
      this.getGeminiUnavailableMessage();

    // Only return products if the response mentions specific items
    const shouldIncludeProducts = this.isProductRelatedResponse(responseText);

    return {
      text: responseText,
      products: shouldIncludeProducts
        ? products.slice(0, 3).map((p) => ({
            id: p.id,
            name: p.product_name,
            imageUrl: p.product_image,
            price: Number(p.product_price),
            size: p.size,
            storeId: p.store?.id,
          }))
        : [],
    };
  }

  private isProductRelatedResponse(text: string): boolean {
    const productKeywords = [
      'recommend',
      'suggest',
      'try',
      'available',
      'product',
      'item',
      'here are',
      'options',
    ];
    return productKeywords.some((keyword) =>
      text.toLowerCase().includes(keyword.toLowerCase()),
    );
  }

  public isOrderRelatedPrompt(prompt: string): boolean {
    const orderKeywords = [
      'order',
      'purchase',
      'buy',
      'bought',
      'history',
      'previous order',
      'track order',
    ];
    return orderKeywords.some((keyword) =>
      prompt.toLowerCase().includes(keyword.toLowerCase()),
    );
  }

  private async handleOrderRelatedRequest(
    userId: number,
    prompt: string,
  ): Promise<GeminiResponseDto> {
    const orders = await this.getUserOrders(userId);
    // Generated order codes are `ORD` followed by six nanoid characters.
    // The fixed suffix length prevents ordinary words like "order" from
    // being mistaken for a code.
    const requestedOrderId = prompt
      .match(/\bORD[A-Z0-9]{6}\b/i)?.[0]
      .toUpperCase();
    const matchedOrder = requestedOrderId
      ? orders.find((order) => order.order_id?.toUpperCase() === requestedOrderId)
      : undefined;

    if (requestedOrderId && !matchedOrder) {
      return {
        text: `I couldn't find order ${requestedOrderId} among your five most recent orders. Please check the code or view your orders for the latest details.`,
        products: [],
      };
    }

    if (orders.length === 0) {
      return {
        text: "You haven't placed any orders yet. When you do, I'll be able to help you track them and reorder items!",
        products: [],
      };
    }

    if (this.isAskingForMultipleOrders(prompt)) {
      const summaries = orders.map((order) => {
        const date = new Date(order.created_at).toLocaleDateString('en-KE', {
          timeZone: 'Africa/Nairobi',
        });
        return `${order.order_id} — ${date}, ${order.status.replace(/_/g, ' ')}, payment ${order.payment_status}`;
      });
      return {
        text: `Here are your ${orders.length} most recent orders: ${summaries.join('; ')}.`,
        products: [],
      };
    }

    const lastOrder = matchedOrder ?? orders[0];
    const products =
      lastOrder.products?.map((p) => ({
        id: p.id,
        name: p.product_name,
        imageUrl: p.product_image,
        price: Number(p.product_price),
        size: p.size,
        storeId: p.store?.id,
      })) || [];

    const orderDate = new Date(lastOrder.created_at).toLocaleDateString('en-KE', {
      timeZone: 'Africa/Nairobi',
    });
    const productNames = products.map((p) => p.name).join(', ');
    if (this.isAskingForOrderStatus(prompt)) {
      return {
        text: `Order ${lastOrder.order_id} from ${orderDate} is ${lastOrder.status.replace(/_/g, ' ')}. Payment is ${lastOrder.payment_status}.`,
        products: [],
      };
    }

    return {
      text: this.isAskingForLastOrderProducts(prompt)
        ? `Order ${lastOrder.order_id} from ${orderDate} included: ${productNames || 'no product details are available'}.`
        : `Order ${lastOrder.order_id} from ${orderDate} is ${lastOrder.status.replace(/_/g, ' ')} and its payment is ${lastOrder.payment_status}.`,
      products: this.isAskingForLastOrderProducts(prompt)
        ? products.slice(0, 3)
        : [],
    };
  }

  private isAskingForOrderStatus(prompt: string): boolean {
    const keywords = ['where is', 'status', 'track', 'location', 'when will'];
    return keywords.some((k) => prompt.toLowerCase().includes(k));
  }

  private isAskingForLastOrderProducts(prompt: string): boolean {
    const keywords = [
      'what was',
      'what did i order',
      'last order',
      'previous order',
      'what products',
    ];
    return keywords.some((k) => prompt.toLowerCase().includes(k));
  }

  private isAskingForMultipleOrders(prompt: string): boolean {
    return /\b(?:my orders|all (?:my )?orders|order history|recent orders|orders in general)\b/i.test(
      prompt,
    );
  }
  // --------------------------
  // AUTHENTICATED USER METHODS
  // --------------------------

  // private async handleAuthenticatedRequest(
  //   userId: number,
  //   prompt: string,
  // ): Promise<string> {
  //   const preferences = await this.getUserPreferences(userId);
  //   const products =
  //     await this.productService.getProductsByCategories(preferences);
  //   const productNames = products.map((p) => p.product_name).join(', ');

  //   const finalPrompt = `
  //     ${this.getWebsiteContext()}

  //     User preferences: ${preferences.join(', ') || 'No preferences yet'}
  //     Available products matching preferences: ${productNames || 'None'}

  //     User question: ${prompt}

  //     Respond with:
  //     1. Friendly greeting acknowledging their preferences if available at the start of the chat session
  //     2. Helpful answer to their question
  //     3. If recommending products, suggest 2-3 options max
  //     4. End with a friendly note or question
  //   `;

  //   const response = await this.genAI.models.generateContent({
  //     model: 'gemini-2.5-flash',
  //     contents: [{ role: 'user', parts: [{ text: finalPrompt }] }],
  //   });

  //   return response.text ?? 'Let me check that for you!';
  // }

  private async getUserPreferences(userId: number): Promise<string[]> {
    try {
      const user = await this.userRepository.findOne({
        where: { id: userId },
        relations: ['orders', 'orders.products', 'orders.products.categories'],
      });

      if (!user) return [];

      const categoryCount: Record<string, number> = {};

      user.orders
        ?.filter(
          (order) =>
            order.payment_status === PaymentStatus.SUCCESS ||
            order.status === OStatus.DELIVERED,
        )
        .forEach((order) => {
        order.products?.forEach((product) => {
          product.categories?.forEach((category) => {
            if (category?.category_name) {
              categoryCount[category.category_name] =
                (categoryCount[category.category_name] || 0) + 1;
            }
          });
        });
      });

      const sorted = Object.entries(categoryCount).sort((a, b) => b[1] - a[1]);
      return sorted.slice(0, 3).map(([category]) => category);
    } catch (error) {
      console.error('Error getting user preferences:', error);
      return [];
    }
  }

  async getUserOrders(userId: number): Promise<Order[]> {
    try {
      return await this.orderRepository.find({
        where: { customer: { id: userId } },
        relations: ['products', 'products.categories', 'products.store'],
        order: { created_at: 'DESC' },
        take: 5,
      });
    } catch (error) {
      console.error('Error getting user orders:', error);
      return [];
    }
  }

  async getUserPurchaseHistory(userId: number): Promise<Order[]> {
    try {
      return await this.orderRepository.find({
        where: [
          { customer: { id: userId }, payment_status: PaymentStatus.SUCCESS },
          { customer: { id: userId }, status: OStatus.DELIVERED },
        ],
        relations: ['products', 'products.categories', 'products.store'],
        order: { created_at: 'DESC' },
        take: 10,
      });
    } catch (error) {
      console.error('Error getting completed purchase history:', error);
      return [];
    }
  }

  async generateSmartShoppingList(
    userId: number,
  ): Promise<{ suggestions: string[]; products: any[] }> {
    try {
      const orders = await this.getUserPurchaseHistory(userId);
      if (orders.length === 0) {
        return {
          suggestions: ['Start shopping to get personalized suggestions!'],
          products: [],
        };
      }

      const { frequentProducts } = await this.analyzePurchasePatterns(orders);
      const availableProducts = await this.productService.getAvailableProductsByIds(
        frequentProducts.map((product) => product.id),
      );
      const productNames = availableProducts
        .map((p) => p.product_name)
        .join(', ');

      if (!availableProducts.length) {
        return {
          suggestions: ['Your frequently purchased items are not currently in stock.'],
          products: [],
        };
      }

      const prompt = `
        ${this.getWebsiteContext()}
        
        Based on a user's frequent purchases of these items:
        ${productNames}
        
        Generate:
        1. A short friendly explanation that these are their regularly purchased items
        2. A question asking if they want to add any to their cart
        3. A reminder that they can always modify the list
      `;

      const response = await this.generateWithGemini(prompt);

      return {
        suggestions: [
          response ?? 'Here are your regularly purchased items:',
          'Would you like to add any of these to your cart?',
        ],
        products: availableProducts,
      };
    } catch (error) {
      console.error('Error generating smart list:', error);
      return {
        suggestions: [
          "We're having trouble generating your smart list. Please try again later.",
        ],
        products: [],
      };
    }
  }

  private async analyzePurchasePatterns(orders: Order[]): Promise<{
    suggestions: string[];
    frequentProducts: any[];
  }> {
    // Analyze purchase frequency
    const productFrequency: Record<
      string,
      { product: any; count: number; lastPurchased: Date }
    > = {};

    orders.forEach((order) => {
      order.products?.forEach((product) => {
        const productName = product.product_name;
        if (!productFrequency[productName]) {
          productFrequency[productName] = {
            product,
            count: 0,
            lastPurchased: order.created_at,
          };
        }
        productFrequency[productName].count += 1;
        if (order.created_at > productFrequency[productName].lastPurchased) {
          productFrequency[productName].lastPurchased = order.created_at;
        }
      });
    });

    // Find products that might need restocking
    const now = new Date();
    const suggestions: string[] = [];
    const frequentProducts: any[] = [];

    Object.entries(productFrequency).forEach(([productName, data]) => {
      const daysSinceLastPurchase = Math.floor(
        (now.getTime() - new Date(data.lastPurchased).getTime()) /
          (1000 * 60 * 60 * 24),
      );

      // Simple heuristic: if purchased at least 3 times and average purchase interval is passed
      const averageInterval =
        orders.length > 1 ? Math.floor(30 / (data.count / orders.length)) : 30;

      if (data.count >= 3) {
        frequentProducts.push(data.product);

        if (daysSinceLastPurchase >= averageInterval) {
          suggestions.push(
            `You usually buy ${productName} every ~${averageInterval} days. It's been ${daysSinceLastPurchase} days since your last purchase. Want to restock?`,
          );
        }
      }
    });

    // Sort frequent products by count
    frequentProducts.sort((a, b) => {
      const countA = productFrequency[a.product_name]?.count || 0;
      const countB = productFrequency[b.product_name]?.count || 0;
      return countB - countA;
    });

    return {
      suggestions,
      frequentProducts: frequentProducts.slice(0, 10), // Return top 10
    };
  }
}
