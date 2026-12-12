import { useRef, useEffect } from 'react'
import { useChat } from '../../../contexts/ChatContext'
import { MessageBubble } from '../components/MessageBubble'
import { TypingIndicator } from '../components/TypingIndicator'
import { ChatProductCard } from '../components/ChatProductCard'
import { WelcomeScreen } from '../components/WelcomeScreen'

export const ChatMessages = () => {
  const { messages, streamingText, isTyping, products, suggestedPrompts, sendMessage } = useChat()
  const messagesEndRef = useRef(null)

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, streamingText, suggestedPrompts])

  const hasMessages = messages.length > 0 || streamingText

  return (
    <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 custom-scrollbar bg-gray-50">
      {/* Welcome screen (empty state) */}
      {!hasMessages && (
        <WelcomeScreen onSelectPrompt={sendMessage} />
      )}

      {/* Message list */}
      {messages.map((msg, i) => (
        <MessageBubble key={i} message={msg} />
      ))}

      {/* Product cards (after last assistant message) */}
      {products && products.length > 0 && (
        <div className="space-y-2">
          {products.map((product, i) => (
            <ChatProductCard
              key={i}
              product={product}
              position={i + 1}
              requestId={product.requestId || null}
            />
          ))}
          <button
            onClick={() => window.dispatchEvent(new CustomEvent('posmart:scroll_to_recommended'))}
            className="w-full text-center py-2 px-3 bg-gradient-to-r from-emerald-50 to-indigo-50 border border-emerald-200 text-emerald-700 hover:text-emerald-800 rounded-xl text-xs font-semibold hover:shadow-sm transition-all duration-150 flex items-center justify-center gap-1.5"
          >
            <span>View All Recommendations on Homepage</span>
            <span>→</span>
          </button>
        </div>
      )}

      {/* Suggestion chips */}
      {suggestedPrompts && suggestedPrompts.length > 0 && !isTyping && !streamingText && (
        <div className="flex flex-wrap gap-1.5 ml-9 mt-1 animate-fade-in">
          {suggestedPrompts.map((prompt, i) => (
            <button
              key={i}
              onClick={() => sendMessage(prompt)}
              className="text-xs px-2.5 py-1 rounded-full border border-gray-200 text-gray-500 bg-white hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-600 hover:scale-[1.03] active:scale-[0.97] transition-all duration-150 cursor-pointer"
            >
              {prompt}
            </button>
          ))}
        </div>
      )}

      {/* Streaming text */}
      {streamingText && (
        <MessageBubble
          message={{ role: 'assistant', content: streamingText }}
          isStreaming={true}
        />
      )}

      {/* Typing indicator */}
      {isTyping && !streamingText && (
        <TypingIndicator />
      )}

      <div ref={messagesEndRef} />
    </div>
  )
}
