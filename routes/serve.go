package routes

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/pprof"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sirupsen/logrus"

	"github.com/wrfly/yasuser/config"
	"github.com/wrfly/yasuser/filter"
	s "github.com/wrfly/yasuser/shortener"
)

const _MaxURLLength = 1 << 11

// Serve routes
func Serve(conf config.SrvConfig,
	shortener s.Shortener, filter filter.Filter) error {
	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, os.Interrupt, syscall.SIGTERM)

	srv := newServer(conf, shortener, filter)

	e := gin.New()
	e.Use(gin.Recovery())

	e.GET("/", srv.handleIndex())
	e.POST("/", srv.shortenURL())
	e.GET("/:code", srv.restoreShortLink())

	// go tool pprof
	if conf.Pprof {
		e.GET("/debug/pprof/", func(c *gin.Context) {
			pprof.Index(c.Writer, c.Request)
		})
		e.GET("/debug/pprof/:x", func(c *gin.Context) {
			pprof.Index(c.Writer, c.Request)
		})
	}

	httpServer := http.Server{
		Addr:              fmt.Sprintf(":%d", conf.Port),
		Handler:           e,
		ReadHeaderTimeout: 10 * time.Second,
	}

	errChan := make(chan error, 1)
	go func() {
		errChan <- httpServer.ListenAndServe()
	}()
	logrus.Infof("Server running at [ http://0.0.0.0:%d ], with domain [ %s ]",
		conf.Port, conf.Domain)

	select {
	case <-sigChan:
		logrus.Info("Shutting down the server")
		ctx, cancel := context.WithTimeout(context.Background(), time.Second*5)
		defer cancel()
		err := httpServer.Shutdown(ctx)
		if closer, ok := shortener.(io.Closer); ok {
			if cerr := closer.Close(); cerr != nil {
				logrus.Errorf("close shortener error: %v", cerr)
			}
		}
		logrus.Info("Server shutdown")
		return err
	case err := <-errChan:
		if closer, ok := shortener.(io.Closer); ok {
			_ = closer.Close()
		}
		return err
	}
}
