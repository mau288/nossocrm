import { createClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'

/**
 * Função pública `GET` do projeto.
 *
 * @param {Request} request - Objeto da requisição.
 * @returns {Promise<NextResponse<unknown>>} Retorna um valor do tipo `Promise<NextResponse<unknown>>`.
 */
export async function GET(request: Request) {
    const { searchParams, origin } = new URL(request.url)
    const code = searchParams.get('code')
    // ARK (19/12/2026): `next` vinha da URL e era colado depois do host sem conferencia —
    // "next=@site.com" ou "next=.site.com" mandava o usuario para fora depois do login.
    // So caminho interno: comeca com uma barra e nao com duas.
    const rawNext = searchParams.get('next') ?? '/dashboard'
    const next = /^\/(?![\/\\])/.test(rawNext) ? rawNext : '/dashboard'

    if (code) {
        const supabase = await createClient()
        const { error } = await supabase.auth.exchangeCodeForSession(code)

        if (!error) {
            const forwardedHost = request.headers.get('x-forwarded-host')
            const isLocalEnv = process.env.NODE_ENV === 'development'

            if (isLocalEnv) {
                return NextResponse.redirect(`${origin}${next}`)
            } else if (forwardedHost) {
                return NextResponse.redirect(`https://${forwardedHost}${next}`)
            } else {
                return NextResponse.redirect(`${origin}${next}`)
            }
        }
    }

    // Return the user to an error page with instructions
    return NextResponse.redirect(`${origin}/auth/auth-code-error`)
}
