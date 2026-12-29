"use client"

import { useState } from "react"
import Link from "next/link"
import { useForm, Controller } from "react-hook-form"
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema"
import { z } from "zod"
import { Loader2 } from "lucide-react"

import { api, ApiError } from "@/lib/api"
import { getAuthErrorMessage } from "@/lib/auth-errors"
import { AuthShell } from "@/components/auth-shell"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { EmailInput } from "@/components/ui/email-input"

const requestSchema = z.object({
  email: z.email("Enter a valid email address"),
})

type RequestValues = z.infer<typeof requestSchema>

/**
 * Shared password-reset request card used by `/forgot-password` and the
 * token-less fallback on `/auth/reset-password`.
 */
export function ForgotPasswordForm() {
  const [submitted, setSubmitted] = useState(false)
  const [submitError, setSubmitError] = useState("")
  const {
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<RequestValues>({
    resolver: standardSchemaResolver(requestSchema),
    defaultValues: { email: "" },
  })

  const onSubmit = handleSubmit(async (values) => {
    setSubmitError("")
    try {
      // The endpoint answers the same neutral success whether or not the
      // address exists (anti-enumeration), so success copy stays conditional.
      await api.requestPasswordReset(values.email)
      setSubmitted(true)
    } catch (err) {
      // Deployment misconfiguration (api early-guard 503): without outbound
      // email no link can ever arrive, so "check your inbox" would strand the
      // user — say so instead of pretending the email is on its way.
      if (err instanceof ApiError && err.code === "EMAIL_NOT_CONFIGURED") {
        setSubmitError(
          "Email delivery isn't set up on this server, so a reset link can't be sent. Please contact support."
        )
        return
      }
      setSubmitError(getAuthErrorMessage(err, "Reset"))
    }
  })

  if (submitted) {
    return (
      <AuthShell>
        <Card>
          <CardHeader className="text-center">
            <CardTitle className="text-xl">Check your email</CardTitle>
            <CardDescription>
              If an account exists for that address, we sent a link to reset
              your password. It expires in 60 minutes.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <FieldDescription className="text-center">
              <Link
                href="/login"
                className="underline-offset-2 hover:underline"
              >
                Back to sign in
              </Link>
            </FieldDescription>
          </CardContent>
        </Card>
      </AuthShell>
    )
  }

  return (
    <AuthShell>
      <Card>
        <CardHeader className="text-center">
          <CardTitle className="text-xl">Forgot your password?</CardTitle>
          <CardDescription>
            Enter your account email and we&apos;ll send you a link to reset
            your password.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form method="post" onSubmit={onSubmit} noValidate>
            <FieldGroup>
              <Field data-invalid={Boolean(errors.email) || undefined}>
                <FieldLabel htmlFor="email">Email</FieldLabel>
                <Controller
                  control={control}
                  name="email"
                  render={({ field }) => (
                    <EmailInput
                      {...field}
                      id="email"
                      placeholder="you@example.com"
                      autoComplete="email"
                      autoFocus
                      aria-invalid={Boolean(errors.email) || undefined}
                    />
                  )}
                />
                <FieldError
                  errors={
                    errors.email
                      ? [{ message: errors.email.message }]
                      : submitError
                        ? [{ message: submitError }]
                        : undefined
                  }
                />
              </Field>
              <Field>
                <Button
                  type="submit"
                  disabled={isSubmitting}
                  className="w-full"
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 className="size-4 animate-spin" aria-hidden />
                      Sending reset link
                    </>
                  ) : (
                    "Send reset link"
                  )}
                </Button>
              </Field>
              <FieldDescription className="text-center">
                Remembered it?{" "}
                <Link
                  href="/login"
                  className="underline-offset-2 hover:underline"
                >
                  Back to sign in
                </Link>
              </FieldDescription>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </AuthShell>
  )
}
