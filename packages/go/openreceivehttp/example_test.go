package openreceivehttp_test

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"net/http"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/openreceivehttp"
)

var (
	db     *sql.DB
	engine *openreceive.Engine
)

func sessionUser(*http.Request) string { return "" }

func Example() {
	payments, err := openreceivehttp.New(engine, openreceivehttp.Options{
		// Who may act on the order? The application's own session decides.
		Authorize: func(r *http.Request, call openreceivehttp.Call) (bool, error) {
			var owner string
			err := db.QueryRowContext(r.Context(), "SELECT owner FROM orders WHERE id = $1", call.Reference).Scan(&owner)
			if errors.Is(err, sql.ErrNoRows) {
				return false, nil
			}
			return owner != "" && owner == sessionUser(r), err
		},
		// What does it cost? The order row decides, never the request.
		AmountFor: func(ctx context.Context, reference string) (openreceivehttp.Order, error) {
			var total, title string
			err := db.QueryRowContext(ctx, "SELECT total, title FROM orders WHERE id = $1", reference).Scan(&total, &title)
			if errors.Is(err, sql.ErrNoRows) {
				return openreceivehttp.Order{}, openreceive.ErrUnknownReference
			}
			return openreceivehttp.Order{Amount: openreceive.Fiat("USD", total), Description: title}, err
		},
	})
	if err != nil {
		log.Fatal(err)
	}

	mux := http.NewServeMux()
	mux.Handle("/openreceive/", payments)

	// The other routers take an http.Handler too:
	//
	//	chi:   router.Mount("/openreceive", payments)
	//	Gin:   router.Any("/openreceive/*path", gin.WrapH(payments))
	//	Echo:  e.Any("/openreceive/*", echo.WrapHandler(payments))
	//	Fiber: app.All("/openreceive/*", adaptor.HTTPHandler(payments))
	log.Fatal(http.ListenAndServe("localhost:8080", mux))
}
